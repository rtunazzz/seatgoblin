// The hosted watchers: one per user with a watch list and somewhere to send
// alerts, all polled together on one process-wide schedule, so equal asks from
// several users share a request. One user's failure never touches another's:
// each reads, alerts and backs off on its own.
import fs from "node:fs";
import path from "node:path";
import { canonicalStateFile, openCheckoutClaim } from "./claims.mjs";
import { GONE_AFTER_MS, openState } from "./state.mjs";
import { openAlerts } from "./alerts.mjs";
import { createWatcher } from "./watcher.mjs";
import { nextBackoff, poll } from "./poll.mjs";
import { buildTargets, pushMessage } from "./notify.mjs";
import { writeFileAtomic } from "./auth.mjs";
import { PROVIDERS } from "./providers.mjs";
import { isSlot, matchId, shopId } from "./gate.mjs";
import { fmtClock } from "./time.mjs";
import { offerEnds } from "./embeds.mjs";
import { dropDevice, loadHosted, markFailing, places, readUsers, ready, routeOf, watchKey } from "./host-store.mjs";
import { and, failingAlert, summaryAlert, validPause, verdict, waiting } from "./host-when.mjs";
import { MAX_PLAINTEXT, pushRequest } from "./webpush.mjs";

// Seconds between cycles, raised to the slowest watched provider's minimum.
export const HOST_EVERY_SECONDS = 60;

/** The cycle in ms for every watched shop: HOST_EVERY_SECONDS, or a slower provider's minimum. */
export function hostInterval(shops) {
  let seconds = HOST_EVERY_SECONDS;
  for (const shop of shops) seconds = Math.max(seconds, PROVIDERS[shop.provider].features.minPollSeconds || 0);
  return seconds * 1000;
}

// How long a push service may hold an alert for a phone that is off, as ntfy
// keeps one: never past when what it names ends, and the message says when it
// was found, so a late one reads as late.
export const ALERT_TTL = 12 * 3600;

/**
 * `spec` as `buildTargets` takes it: each page-notification device a target
 * of its own, whose push service is asked by `push` (`keys`, `subject`).
 * `ttl` caps how long a message may wait, and `gone`, `failed` and
 * `delivered` hear about the device by what its service answered.
 */
export function pushSpec(spec, push, { ttl = ALERT_TTL, gone, failed, delivered } = {}) {
  if (!spec?.push) return spec;
  return {
    ...spec,
    push: spec.push.map((device) => ({
      id: device.id,
      request: (e, button, urgency, expires) => {
        const left = Number.isFinite(expires) ? expires - Math.floor(Date.now() / 1000) : ttl;
        return pushRequest(device, pushMessage(e, button, MAX_PLAINTEXT), { ...push, ttl: Math.max(0, Math.min(ttl, left)), urgency });
      },
      gone: () => gone?.(device),
      failed: () => failed?.(device),
      delivered: () => delivered?.(device),
    })),
  };
}

/** A place's target name, as `buildTargets` names the target its spec makes. */
const targetName = (place) => (place.spec.push ? `push ${place.id}` : place.kind);

// What a place didn't take is owed to it: kept in the friend's directory and
// posted again each round, until the place takes it or the alert is of no
// more use. The newest this many.
const OWED_FILE = "owed.json";
const MAX_OWED = 50;

/**
 * A friend's owed alerts as their last run left them, written again on each
 * change, and by target name what is on its way to that target now (`busy`):
 * kept across a rebuilt notifier, so nothing is posted to a place twice at once.
 */
export function owedList(dir) {
  const file = path.join(dir, OWED_FILE);
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return {
    list: Array.isArray(list) ? list : [],
    busy: new Map(),
    save() {
      if (this.list.length) writeFileAtomic(file, `${JSON.stringify(this.list)}\n`);
      else fs.rmSync(file, { force: true });
    },
  };
}

// What each watch (`shopId`) held while it waited, by match id: what of it is
// still found once the watch may alert again comes as one summary. Kept in the
// friend's directory, so a restart in between changes nothing. Beside it, by
// offer (`offerId`), the places that took a held offer from another watch.
const HELD_FILE = "held.json";
const GIVEN_FILE = "given.json";

/** A friend's held matches as their last run left them; `save` writes them when they changed. */
export function heldList(dir) {
  const file = path.join(dir, HELD_FILE);
  const givenFile = path.join(dir, GIVEN_FILE);
  const read = (from) => {
    try {
      const value = JSON.parse(fs.readFileSync(from, "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };
  const sets = (value) =>
    new Map(
      Object.entries(value)
        .filter(([, list]) => Array.isArray(list))
        .map(([key, list]) => [key, new Set(list.filter((one) => typeof one === "string"))]),
    );
  const held = sets(read(file));
  const given = sets(read(givenFile));
  // When a complete answer first lacked a held match; as for a seen table, a second absence GONE_AFTER_MS later ends its hold.
  const missing = new Map();
  const offers = () => new Set([...held.values()].flatMap((ids) => [...ids].map((id) => id.slice(id.indexOf("|")))));
  const text = (map) => JSON.stringify(Object.fromEntries([...map].filter(([, ids]) => ids.size).map(([key, ids]) => [key, [...ids]])));
  const saved = { [file]: text(held), [givenFile]: text(given) };
  const write = (to, map) => {
    const now = text(map);
    if (now === saved[to]) return;
    if (now !== "{}") writeFileAtomic(to, `${now}\n`);
    else fs.rmSync(to, { force: true });
    saved[to] = now;
  };
  return {
    /** The places that took `offer` from another watch while one held it. */
    given: (offer) => given.get(offer) ?? new Set(),
    /** `place` took `offer`: while a watch holds it, its release leaves that place out, after a restart too. */
    give(offer, place) {
      if (!offers().has(offer)) return;
      if (!given.has(offer)) given.set(offer, new Set());
      given.get(offer).add(place);
      write(givenFile, given);
    },
    /** Hold `ids` of watch `shop`; how many of them weren't held yet. */
    hold(shop, ids) {
      if (!held.has(shop)) held.set(shop, new Set());
      const mine = held.get(shop);
      const before = mine.size;
      for (const id of ids) mine.add(id);
      return mine.size - before;
    },
    /** Whether any of `ids` of `shop` is held. */
    has: (shop, ids) => ids.some((id) => held.get(shop)?.has(id)),
    /** Hold `ids` of `shop` no more. */
    drop: (shop, ids) => ids.forEach((id) => held.get(shop)?.delete(id)),
    /** A complete answer for `shop` at `now` found `found`: what it lacked twice, a minute apart, is gone, and if it comes back it is new. */
    found(shop, found, now) {
      held.get(shop)?.forEach((id, _, mine) => {
        if (found.has(id)) return missing.delete(id);
        if (!missing.has(id)) return missing.set(id, now);
        if (now - missing.get(id) < GONE_AFTER_MS) return;
        mine.delete(id);
        missing.delete(id);
      });
    },
    /**
     * Name `shop`'s held offers by its `prefix` now. An offer's match id is
     * its watch's state prefix, `|`, and the offer; an area that changed
     * size has a new prefix for the same offers.
     */
    rebase(shop, prefix) {
      const mine = held.get(shop);
      if (mine) held.set(shop, new Set([...mine].map((id) => prefix + id.slice(id.indexOf("|")))));
    },
    /** Forget every watch not in `watched`, as one stopped holds nothing. */
    keep: (watched) => [...held.keys()].forEach((shop) => watched.has(shop) || held.delete(shop)),
    save() {
      write(file, held);
      const still = offers();
      for (const offer of given.keys()) if (!still.has(offer)) given.delete(offer);
      write(givenFile, given);
    },
  };
}

// The watches a friend was told can't be checked, by `shopId`: kept in their
// directory, so a restart neither tells them again nor forgets to tell them
// once it works again.
const FAILING_FILE = "failing.json";

/** A friend's failing watches: those they were told of (`told`, saved by `save`), and how many rounds in a row each failed (`streak`). */
export function failingList(dir) {
  const file = path.join(dir, FAILING_FILE);
  let read = [];
  try {
    read = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  return {
    told: new Set(Array.isArray(read) ? read.filter((shop) => typeof shop === "string") : []),
    streak: new Map(),
    save() {
      if (this.told.size) writeFileAtomic(file, `${JSON.stringify([...this.told])}\n`);
      else fs.rmSync(file, { force: true });
    },
  };
}

/** A friend who hid nothing and paused nothing. */
export const NOBODY = { hidden: new Set(), paused: undefined };

/** What of `user` decides their alerts: the shops they hid, by id, and a pause of everything. */
export const friendOf = (user) => ({
  hidden: new Set((Array.isArray(user.hidden) ? user.hidden : []).map((shop) => shop?.id).filter(Boolean)),
  paused: validPause(user.paused) ? user.paused : undefined,
});

/** The offer `item` is, by what names it on the site: its match id after its watch's prefix. Null for a table. */
const offerId = (item) => {
  const id = !isSlot(item) && matchId(item);
  return id ? id.slice(id.indexOf("|")) : null;
};
/** The offer an alert is about, or null. */
const offerOf = (alert) => (alert.items?.length === 1 ? offerId(alert.items[0]) : null);
/** The watches an owed alert stands for. */
const watchesOf = (entry) => entry.shops ?? [entry.shop];

/**
 * A friend's notifier. Each alert goes to the targets `route(shop)` names
 * for the watch it is about (`shops[i]`, a `shopId`). Every target is posted
 * to at once, and a send resolves once each alert is safe: kept on disk for its places, or
 * taken by one of them, or answered by all; so a slow or failing place holds
 * back no other, nor the friend's round. It never throws. An alert is owed to
 * each of its places (`owed`, from `owedList`) from before its first post
 * until that place takes it, so neither a failure nor a restart loses or
 * repeats one; `retry` posts what is owed again.
 * `result(name, ok)` hears how each post to a target went.
 *
 * With `watches` (by `shopId`, as host-when reads them), `friend()` and
 * `holding` (from `heldList`), each alert about `items` first gets its verdict:
 * one dropped goes nowhere, one held goes nowhere now and `send` resolves to
 * its index in `held`, so the watcher leaves it unannounced to find it again;
 * what was held and is sent in one round comes as one summary, linked to the
 * friend's page at `origin`. A new hold is saved at once; what ends a hold is
 * saved by the caller once the round is on disk, so a crash before that sends
 * the summary again, never its parts one by one. A post about no one watch
 * (the watcher's own, such as Check failed) goes nowhere; one about a watch
 * with no matches (a notice) goes to its places. An area's alert names the
 * area.
 */
export function routedNotifier(targets, route, owed, { log, result, watches, friend = () => NOBODY, holding, origin } = {}) {
  // A write that fails (a friend revoked mid-round, a directory that can't be written) costs only that write; true when it was written.
  const save = () => {
    try {
      owed.save();
      return true;
    } catch (err) {
      log?.error("owed-not-saved", { error: err.code ?? err.message });
      return false;
    }
  };

  /**
   * Post `entries` to `target`, but none already on its way there; each it
   * takes is owed to it no more, and `took` hears of it. Resolves to the
   * target's error, or null.
   */
  async function post(target, entries, took) {
    if (!owed.busy.has(target.name)) owed.busy.set(target.name, new Set());
    const busy = owed.busy.get(target.name);
    const mine = entries.filter((entry) => !busy.has(entry));
    if (!mine.length) return null;
    for (const entry of mine) busy.add(entry);
    let error = null;
    try {
      await target.send(
        mine.map((entry) => entry.embed),
        {
          buttons: mine.map((entry) => entry.button),
          expires: mine.map((entry) => entry.expires),
          accepted: (j) => {
            const entry = mine[j];
            try {
              for (const offer of entry.offers ?? []) holding?.give(offer, target.name);
            } catch (err) {
              log?.error("held-not-saved", { error: err.code ?? err.message });
            }
            entry.to = entry.to.filter((name) => name !== target.name);
            entry.taken = true;
            if (owed.list.includes(entry)) {
              if (!entry.to.length) owed.list.splice(owed.list.indexOf(entry), 1);
              save();
            }
            took?.(entry);
          },
        },
      );
    } catch (err) {
      error = err;
      log?.warn("notify-target-failed", { target: target.name, error: err.message });
    } finally {
      for (const entry of mine) busy.delete(entry);
    }
    try {
      result?.(target.name, !error);
    } catch (err) {
      log?.error("place-not-marked", { target: target.name, error: err.code ?? err.message });
    }
    return error;
  }

  /** A post as it goes: its first alert, to `to`, about every watch it stands for; an area's names its areas before the rest of its footer. */
  const named = ({ members, to }) => {
    const { alert } = members[0];
    const shops = members.map((one) => one.alert.shop);
    const out = { ...alert, shops, to };
    if (!watches.get(alert.shop).food || !alert.embed.footer) return out;
    return {
      ...out,
      embed: {
        ...alert.embed,
        footer: { ...alert.embed.footer, text: `${and(shops.map((shop) => watches.get(shop).name))} · ${alert.embed.footer.text}` },
      },
    };
  };

  /**
   * Every watch in `stands` (offer to `shopId`s) that alerts a place one of
   * `entries` about that offer is owed to stands behind it too, so the
   * entry stays owed while any of them is watched. Whether any joined.
   */
  const join = (entries, stands) => {
    let joined = false;
    for (const entry of entries) {
      for (const shop of (entry.offers ?? []).flatMap((offer) => stands.get(offer) ?? [])) {
        if (watchesOf(entry).includes(shop) || !entry.to.some((place) => route(shop).has(place))) continue;
        entry.shops = [...watchesOf(entry), shop];
        joined = true;
      }
    }
    return joined;
  };

  /**
   * `alerts` after their verdicts: what goes now, what a watch held coming
   * back as one summary per set of places; `held` gets the indexes held, and
   * `stands` the watches each offer was found by that may alert it. An offer
   * several watches find goes once to each place, naming every watch that
   * sends it there; one already on its way to a place, or taken there while
   * a watch held it, doesn't go there again. One watch holding an offer
   * another sends now to all its places has had it alerted.
   */
  function judged(alerts, held, stands) {
    const now = Date.now();
    const mates = friend();
    // A post about no one watch is the watcher's own (Check failed and the like), written for whoever runs it: the runner tells a friend what they need.
    alerts = alerts.filter((alert) => alert.shop !== null);
    // A notice about a watch has no matches to judge.
    const said = alerts.map((alert) => (alert.items ? verdict(alert.items, watches.get(alert.shop), mates, now) : "send"));
    const offers = alerts.map(offerOf);
    alerts.forEach((alert, i) => offers[i] && said[i] !== "drop" && stands.set(offers[i], [...(stands.get(offers[i]) ?? []), alert.shop]));
    // Each alert's places: an offer's leave out those it is owed to already, and those that took it while a watch held it.
    const to = alerts.map((alert, i) => {
      if (!offers[i]) return route(alert.shop);
      const had = new Set([
        ...holding.given(offers[i]),
        ...owed.list.filter((entry) => entry.offers?.includes(offers[i])).flatMap((entry) => entry.to),
      ]);
      return new Set([...route(alert.shop)].filter((place) => !had.has(place)));
    });
    const going = new Map();
    alerts.forEach((alert, i) => {
      if (offers[i] && said[i] === "send") going.set(offers[i], new Set([...(going.get(offers[i]) ?? []), ...to[i]]));
    });
    let fresh = 0;
    alerts.forEach((alert, i) => {
      if (said[i] !== "hold") return;
      const sent = going.get(offers[i]);
      if (sent && [...to[i]].every((place) => sent.has(place))) {
        said[i] = "drop";
        return;
      }
      held.add(alert.index);
      const added = holding.hold(alert.shop, alert.items.map(matchId));
      if (added) log?.info("alert-held", { shop: alert.shop, matches: added });
      fresh += added;
    });
    // A new hold is on disk before anything of this round is, so a crash can't turn it into single alerts.
    if (fresh) {
      try {
        holding.save();
      } catch (err) {
        log?.error("held-not-saved", { error: err.code ?? err.message });
      }
    }
    const posts = [];
    const byOffer = new Map();
    for (const [i, alert] of alerts.entries()) {
      if (said[i] === "hold") continue;
      let release = false;
      if (alert.items) {
        const ids = alert.items.map(matchId);
        release = holding.has(alert.shop, ids);
        holding.drop(alert.shop, ids);
      }
      if (said[i] === "drop") continue;
      if (offers[i]) byOffer.set(offers[i], [...(byOffer.get(offers[i]) ?? []), { alert, release, to: to[i] }]);
      else posts.push({ members: [{ alert, release }], to: to[i] });
    }
    for (const found of byOffer.values()) {
      const by = new Map();
      for (const place of new Set(found.flatMap((one) => [...one.to]))) {
        const members = found.filter((one) => one.to.has(place));
        const key = members.map((one) => one.alert.index).join();
        if (!by.has(key)) by.set(key, { members, to: new Set() });
        by.get(key).to.add(place);
      }
      posts.push(...by.values());
    }
    const out = [];
    const releases = new Map();
    for (const post of posts) {
      if (!post.members.some((one) => one.release)) {
        out.push(named(post));
        continue;
      }
      const places = [...post.to].sort().join("\n");
      releases.set(places, [...(releases.get(places) ?? []), post]);
    }
    for (const group of releases.values()) {
      if (group.length === 1) {
        out.push(named(group[0]));
        continue;
      }
      const summary = summaryAlert(
        group.map(({ members }) => ({ names: members.map((one) => watches.get(one.alert.shop).name), items: members[0].alert.items })),
        origin,
      );
      const shops = [...new Set(group.flatMap(({ members }) => members.map((one) => one.alert.shop)))];
      out.push({ ...summary, shop: shops[0], shops, to: group[0].to, items: group.flatMap(({ members }) => members[0].alert.items) });
    }
    return out;
  }

  return {
    targets,
    async send(embeds, { buttons = [], expires = [], shops = [], items: about = [] } = {}) {
      let posts = embeds.map((embed, index) => ({
        embed,
        button: buttons[index] ?? null,
        expires: expires[index] ?? null,
        shop: shops[index] ?? null,
        items: about[index] ?? null,
        index,
      }));
      const held = new Set();
      const stands = new Map();
      if (watches) posts = judged(posts, held, stands);
      // An alert is of use until what it names ends, and at most as long as a push service keeps one.
      const until = Math.floor(Date.now() / 1000) + ALERT_TTL;
      const items = posts.map(({ embed, button, expires: ends, shop, shops: about, to, items: named }) => ({
        embed,
        button,
        expires: ends,
        until: Math.min(ends ?? until, until),
        shop,
        to: [...(to ?? route(shop))],
        taken: false,
        // An alert that stands for several watches goes where any of them still alerts.
        ...(about?.length > 1 && { shops: about }),
        // An offer's shop, so what is owed of it is dropped if the friend hides it.
        ...(named?.length === 1 && named[0].vendorId && { vendor: named[0].vendorId }),
        // The offers it names, so no other watch sends one where it is owed, nor where it was taken.
        ...(named?.some(offerId) && { offers: named.map(offerId).filter(Boolean) }),
      }));
      const alerts = items.filter((item) => item.shop !== null && item.to.length);
      // A watch that found an offer and alerts a place it is owed to relies on that alert there: it stays owed while any of them is watched.
      const joined = join(owed.list, stands);
      join(alerts, stands);
      // An alert on disk is safe: what its places didn't take yet goes again, after a restart too.
      let kept = new Set();
      if (joined && !alerts.length) save();
      if (alerts.length) {
        owed.list.push(...alerts);
        owed.list.splice(0, owed.list.length - MAX_OWED);
        if (save()) kept = new Set(owed.list);
      }
      const open = new Map(items.map((item) => [item, item.to.length]));
      let finish;
      const finished = new Promise((resolve) => (finish = resolve));
      const check = () => items.every((item) => item.taken || kept.has(item) || !open.get(item)) && finish();
      for (const [target, mine] of targets.map((target) => [target, items.filter((item) => item.to.includes(target.name))])) {
        if (!mine.length) continue;
        post(target, mine, check).finally(() => {
          for (const item of mine) open.set(item, open.get(item) - 1);
          check();
        });
      }
      check();
      await finished;
      return { held };
    },
    /**
     * Post what is owed again. An alert past its use is dropped, and each is
     * owed only to the places its watch alerts now: one no place took, whose
     * places all left, goes to the watch's places now, and one of a watch no
     * longer on the list goes nowhere. Each alert is its own post, one at a
     * time to each place: one the place refuses as a message holds back none
     * behind it, while a place that is down, slow or refusing every post, or
     * still busy from an earlier round, gets at most one attempt a round.
     * One of a shop the friend hid is dropped; one of a watch that waits
     * (paused, or outside its alert times) stays owed and goes once it may,
     * unless it expired meanwhile.
     */
    async retry() {
      const now = Math.floor(Date.now() / 1000);
      const before = JSON.stringify(owed.list);
      for (const entry of owed.list) {
        const names = new Set(watchesOf(entry).flatMap((shop) => [...route(shop)]));
        const left = entry.to.filter((name) => names.has(name));
        entry.to = left.length || entry.taken ? left : [...names];
      }
      owed.list = owed.list.filter((entry) => entry.until > now && entry.to.length);
      if (JSON.stringify(owed.list) !== before) save();
      // Whether `entry` may go now: its watch not waiting. One of a shop the friend hid is dropped.
      const may = (entry) => {
        const mates = friend();
        if (!mates.hidden.has(entry.vendor))
          return watchesOf(entry).some((shop) => !watches?.has(shop) || !waiting(watches.get(shop), mates, Date.now()));
        if (owed.list.includes(entry)) {
          owed.list.splice(owed.list.indexOf(entry), 1);
          save();
        }
        return false;
      };
      await Promise.all(
        targets.map(async (target) => {
          if (owed.busy.get(target.name)?.size) return;
          for (const entry of owed.list.filter((one) => one.to.includes(target.name))) {
            // Unless dropped, expired or taken meanwhile, no longer for this place, or not to go now.
            if (
              !owed.list.includes(entry) ||
              entry.until <= Math.floor(Date.now() / 1000) ||
              !entry.to.includes(target.name) ||
              !may(entry)
            )
              continue;
            const error = await post(target, [entry]);
            // A bad request, too large or unprocessable: that message alone.
            if (error && ![400, 413, 422].includes(error.status)) break;
          }
        }),
      );
    },
  };
}

// The most matches kept of one watch's answer; the page says how many more there were.
const MAX_SEEN = 200;

/**
 * A match as the page lists it: only what it shows, and when it stops being
 * on offer; a table also when it `opened`, or null when that isn't known.
 */
function seenItem(item, opened) {
  const shop = item.shop;
  if (isSlot(item)) {
    return {
      kind: "slot",
      date: item.date,
      time: fmtClock(item.seconds),
      party: item.party,
      mode: item.mode ?? null,
      ends: item.epoch * 1000,
      url: item.url || PROVIDERS[shop.provider].shopUrl(shop),
      opened,
    };
  }
  const { vendor, vendorId, name, price, originalPrice, stock, pickupDate, pickupWindow, url, image } = item;
  return {
    kind: "offer",
    vendor,
    vendorId: vendorId ?? null,
    name,
    price,
    originalPrice,
    stock,
    pickupDate,
    pickupWindow,
    url,
    image: image ?? null,
    ends: (offerEnds(item) ?? 0) * 1000,
  };
}

/**
 * Each watch's sight after a round, by its `watchKey`: what its last answered
 * round matched (`at`, `items`, `total`, the shop's `timezone` and public
 * `link`, and `partial` when part of it went unanswered or the site answered
 * only in part), `failed` when its latest
 * round got no answer from the site (and `missing` when, FAILING_ROUNDS rounds
 * in a row, it said every page it was asked for doesn't exist), `idle` when it
 * had nothing to ask. A watch whose requests were all deferred, or that was
 * answered but not read (`outcome` null), keeps its earlier sight. `gap` is
 * the longest time between two answers that still dates a table's opening. A
 * complete answer also ends the hold of what it no longer has. Counts the
 * rounds in a row each watch failed, and returns whether each watch that was
 * asked this round failed, by `shopId`.
 */
function sights(entry, jobs, results, outcome, at, gap) {
  const next = new Map();
  const failing = new Map();
  entry.cfg.shops.forEach((shop, i) => {
    const key = entry.keys[i];
    const before = entry.sights.get(key);
    const mine = jobs.flatMap((job, j) => (shopId(job.shop) === shopId(shop) ? [results[j]] : []));
    const answered = mine.filter((r) => r?.status === "fulfilled").length;
    const { streak } = entry.failing;
    const failed = () => {
      streak.set(shopId(shop), (streak.get(shopId(shop)) ?? 0) + 1);
      const missing = streak.get(shopId(shop)) >= FAILING_ROUNDS && mine.every((r) => r?.status === "rejected" && r.reason?.status === 404);
      failing.set(shopId(shop), true);
      next.set(key, { ...before, idle: false, failed: true, missing });
    };
    if (!mine.length) return next.set(key, { idle: true });
    if (!answered) return mine.some((r) => r?.status === "rejected") ? failed() : before && next.set(key, before);
    streak.set(shopId(shop), 0);
    failing.set(shopId(shop), false);
    if (!outcome) return before && next.set(key, before);
    const items = outcome.current.filter((item) => shopId(item.shop) === shopId(shop)).sort((a, b) => (isSlot(a) ? a.epoch - b.epoch : 0));
    // A table missing from the last complete, successful answer, on a date
    // that answer asked too, opened since then, if that answer was a round
    // ago and not a long gap (a backoff, or Retry-After); one that was there
    // keeps its time, which may be unknown. A date the window rolled onto
    // asks for the first time, so what it holds is no opening. Without such
    // an answer before (a first round, after a restart or an edit), no time
    // is known. The party is part of the watch's version, so it never changes here.
    const complete = before?.opened && !before.partial && !before.failed && at - before.at <= gap;
    const asked = new Set(jobs.flatMap((job) => (job.target && shopId(job.shop) === shopId(shop) ? [job.target.date] : [])));
    const opened = new Map(
      items.filter(isSlot).map((item) => {
        const id = matchId(item);
        return [id, before?.opened?.has(id) ? before.opened.get(id) : complete && before.asked.has(item.date) ? at : null];
      }),
    );
    const partial = answered < mine.length || outcome.partialShops.has(shopId(shop));
    if (!partial) entry.holding.found(shopId(shop), new Set(items.map(matchId)), at);
    next.set(key, {
      at,
      items: items.slice(0, MAX_SEEN).map((item) => seenItem(item, opened.get(matchId(item)) ?? null)),
      total: items.length,
      opened,
      asked,
      timezone: shop.timezone,
      link: PROVIDERS[shop.provider].shopUrl(shop),
      partial,
    });
  });
  entry.sights = next;
  return failing;
}

// Failed rounds in a row before a friend is told a watch can't be checked.
const FAILING_ROUNDS = 3;

// Each user's events carry their id; the log never names a target or a token.
const userLog = (log, id) =>
  Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (event, data) => log[level](event, { user: id, ...data })]));

/**
 * The runner of the users in `data`; `ntfy` is the ntfy server base the
 * allowlist names, and `push` this server's VAPID `keys` and `subject`.
 */
export function createHostRunner({ data, ntfy, push, origin, log }) {
  // By user id: what its watcher was opened from, the watcher, its backoff,
  // its last answered check (`check`), the config text a later check failed
  // on (`failure`), the config text that last had nothing to ask (`idle`),
  // and what its places are owed (`owed`).
  const users = new Map();
  // When each rate-limited provider may be asked again, across every user.
  const retryAt = new Map();

  // A write a post leads to that fails (a friend revoked mid-round, a
  // directory that can't be written) is logged and costs only itself: no
  // alert waits on it, and no other friend's round.
  const quietly =
    (id, write) =>
    (...args) => {
      try {
        write(...args);
      } catch (err) {
        log.error("user-not-saved", { user: id, error: err.code ?? err.message });
      }
    };

  // A device its push service no longer knows leaves the friend's list, by
  // the address that failed: one renewed meanwhile stays. The next cycle's
  // reload sees the change, as it does a device marked failing or working again.
  const devices = (id, dir) => ({
    gone: quietly(id, (device) => {
      if (dropDevice(dir, (d) => d.id === device.id && d.endpoint === device.endpoint, "gone"))
        log.info("push-device-gone", { user: id, device: device.id });
    }),
    failed: quietly(id, (device) => markFailing(dir, device.endpoint, true)),
    delivered: quietly(id, (device) => markFailing(dir, device.endpoint, false)),
  });

  /**
   * The watcher of `id`'s list `cfg` (read from `text`) over the places in `all`, each watch
   * alerting the places it chose, else the usual ones. `owed` is what the
   * friend's places are owed, `holding` the watches that held alerts, and
   * `retry` the replaced watcher's, so a new place or an edit repeats nothing
   * it was retrying.
   */
  function open(id, dir, cfg, text, all, owed, holding, retry) {
    const configFile = path.join(dir, "config.json");
    // Each watch's own places, by the shop the config names, as an alert names it.
    const raw = JSON.parse(text).shops;
    const chosen = new Map(cfg.shops.flatMap((shop, i) => (raw[i].alerts ? [[shopId(shop), raw[i].alerts]] : [])));
    // When each watch alerts, and what its alerts call it.
    const watches = new Map(
      cfg.shops.map((shop, i) => [
        shopId(shop),
        {
          name: raw[i].label || shop.name,
          food: Boolean(PROVIDERS[shop.provider].dateless),
          timezone: shop.timezone,
          ...(raw[i].window && { window: raw[i].window }),
          ...(raw[i].paused !== undefined && { paused: raw[i].paused }),
        },
      ]),
    );
    for (const shop of cfg.shops)
      if (PROVIDERS[shop.provider].statePrefix) holding.rebase(shopId(shop), PROVIDERS[shop.provider].statePrefix(shop));
    const names = new Map(all.map((place) => [place.id, targetName(place)]));
    const to = (shop) => new Set(routeOf(chosen.get(shop), all).map((place) => names.get(place)));
    // An alert of a watch no longer on the list goes nowhere.
    const watched = new Set(cfg.shops.map(shopId));
    const route = (shop) => (watched.has(shop) ? to(shop) : new Set());
    const spec = Object.assign({}, ...all.map((place) => place.spec), { push: all.flatMap((place) => place.spec.push ?? []) });
    const stateFile = path.join(dir, "state.json");
    const claim = openCheckoutClaim(stateFile);
    const own = userLog(log, id);
    // A topic or webhook that refuses alerts is marked, so its row says so; a device is marked by its own post.
    const result = quietly(id, (name, ok) => (name === "ntfy" || name === "discord") && markFailing(dir, name, !ok));
    const notifier = routedNotifier(buildTargets(pushSpec(spec, push, devices(id, dir)), undefined, { redirect: "error" }), route, owed, {
      log: own,
      result,
      watches,
      holding,
      origin,
      friend: () => users.get(id)?.friend ?? NOBODY,
    });
    return {
      cfg,
      notifier,
      watches,
      route,
      // No env: no AUTO_BOOK, AUTO_PAY or card reaches a hosted watcher. Posts
      // never follow a redirect off the allowlisted host.
      watcher: createWatcher({
        cfg,
        configFile,
        notifier,
        state: openState(canonicalStateFile(stateFile), claim, own),
        alerts: openAlerts(stateFile, claim),
        claim,
        log: own,
        env: {},
        dryRun: false,
        retry,
        // What an area held stays owed through an edit of its size, whose first answer is otherwise silent.
        unseen: (shop, key) => holding.has(shopId(shop), [key]),
      }),
    };
  }

  /** Drop the observations in `id`'s state of every watch not in `shops`. */
  function keepObservations(id, dir, shops) {
    const stateFile = path.join(dir, "state.json");
    if (!fs.existsSync(stateFile)) return;
    const state = openState(canonicalStateFile(stateFile), openCheckoutClaim(stateFile), userLog(log, id));
    if (state.retainValues(shops.flatMap((shop) => PROVIDERS[shop.provider].statePrefix?.(shop) ?? []))) state.save();
  }

  /**
   * Forget what `id` was owed, held or told of every watch not in `watched`:
   * a watch stopped and added again starts afresh.
   */
  function forget(id, watched, owed, holding, failing) {
    const gone = (shop) => !watched.has(shop);
    const owes = owed.list.filter((entry) => watchesOf(entry).some(gone));
    const told = [...failing.told].filter(gone);
    for (const shop of failing.streak.keys()) if (gone(shop)) failing.streak.delete(shop);
    holding.keep(watched);
    quietly(id, () => {
      holding.save();
      if (owes.length) {
        // Still owed for the watches that share it.
        for (const entry of owes) entry.shops = watchesOf(entry).filter((shop) => !gone(shop));
        owed.list = owed.list.filter((entry) => watchesOf(entry).length);
        owed.save();
      }
      if (told.length) {
        told.forEach((shop) => failing.told.delete(shop));
        failing.save();
      }
    })();
  }

  /**
   * Pick up edits, new users and revoked ones. An edited user's watcher is
   * replaced and keeps its backoff; one that could not be opened is tried
   * again next cycle.
   */
  function reload() {
    const present = new Set();
    for (const { id, dir, user, error } of readUsers(data)) {
      present.add(id);
      const current = users.get(id);
      let text = null;
      try {
        // A device subscribed under a key this server no longer has can't be reached: it is gone, and its friend is told.
        const stale = (device) => Boolean(push) && device.key !== push.keys.id;
        const dropped = !error && user.devices?.some(stale) && dropDevice(dir, stale, "key");
        if (dropped) {
          log.warn("push-devices-dropped", { user: id, devices: dropped.length, reason: "another key" });
          user.devices = user.devices.filter((device) => !stale(device));
        }
        try {
          text = fs.readFileSync(path.join(dir, "config.json"), "utf8");
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        if (error) throw new Error(`user.json: ${error}`);
        const all = places(user, ntfy).filter(ready);
        const key = JSON.stringify([text, all.map(({ id, on, spec }) => [id, on, spec])]);
        // What the friend hid and paused is read at each alert: it needs no new watcher.
        const friend = friendOf(user);
        if (current?.key === key) {
          current.friend = friend;
          continue;
        }
        // Sights carry over only for watches this text still holds unchanged.
        const cfg = text === null ? null : loadHosted(path.join(dir, "config.json"), text);
        const keys = text === null ? [] : JSON.parse(text).shops.map(watchKey);
        const kept = new Map(keys.filter((k) => current?.sights?.has(k)).map((k) => [k, current.sights.get(k)]));
        const owed = current?.owed ?? owedList(dir);
        const holding = current?.holding ?? heldList(dir);
        const failing = current?.failing ?? failingList(dir);
        forget(id, new Set(cfg?.shops.map(shopId)), owed, holding, failing);
        const entry = {
          id,
          key,
          text,
          dir,
          keys,
          sights: kept,
          watcher: null,
          notifier: null,
          cfg: null,
          owed,
          holding,
          failing,
          friend,
          backoff: current?.backoff ?? 0,
          nextAt: current?.nextAt ?? 0,
          check: current?.check,
          failure: current?.failure,
          idle: current?.idle,
        };
        // Nothing to watch, or no place set up yet: not polled at all. With
        // every place switched off it is, so the page stays current, and its
        // alerts go nowhere.
        if (text !== null && all.length) Object.assign(entry, open(id, dir, cfg, text, all, owed, holding, current?.watcher?.retry));
        // As a watcher does when it opens, so a watch added again looks afresh: without one, here.
        else quietly(id, () => keepObservations(id, dir, cfg?.shops ?? []))();
        users.set(id, entry);
        log.info("user-loaded", {
          user: id,
          shops: entry.cfg?.shops.length ?? 0,
          alerts: all.filter((place) => place.on).map((place) => place.kind),
        });
      } catch (err) {
        if (current?.error !== String(err)) log.error("user-refused", { user: id, error: String(err) });
        users.set(id, {
          id,
          key: null,
          dir,
          keys: [],
          sights: new Map(),
          watcher: null,
          cfg: null,
          owed: current?.owed,
          holding: current?.holding,
          failing: current?.failing,
          backoff: current?.backoff ?? 0,
          nextAt: current?.nextAt ?? 0,
          error: String(err),
          check: current?.check,
          failure: { text },
        });
      }
    }
    for (const id of users.keys()) {
      if (present.has(id)) continue;
      // A retry still running for them stops at its next alert.
      const { owed } = users.get(id);
      if (owed) owed.list = [];
      users.delete(id);
      log.info("user-removed", { user: id });
    }
  }

  /**
   * Tell `entry`'s friend of each watch that `failed` FAILING_ROUNDS rounds in
   * a row, once, in plain words, and once it works again if they were told;
   * neither while the watch waits, so a watch still failing when it opens is
   * told of then, as is one whose places were all off when it reached
   * FAILING_ROUNDS. `failed` is whether each watch checked this round failed.
   */
  async function tell(entry, failed) {
    const { failing, notifier, watches, route } = entry;
    const now = Date.now();
    const news = [];
    for (const [shop, down] of failed) {
      if (waiting(watches.get(shop), entry.friend, now)) continue;
      if (!down && failing.told.delete(shop)) news.push({ shop, kind: "back" });
      if (down && failing.streak.get(shop) >= FAILING_ROUNDS && !failing.told.has(shop) && route(shop).size) {
        failing.told.add(shop);
        const sight = entry.sights.get(entry.keys[entry.cfg.shops.findIndex((one) => shopId(one) === shop)]);
        news.push({ shop, kind: sight?.missing ? "missing" : "down" });
      }
    }
    if (!news.length) return;
    quietly(entry.id, () => failing.save())();
    // One post for the watches of one kind and one page that go to the same places.
    const groups = new Map();
    for (const { shop, kind } of news) {
      const key = JSON.stringify([kind, watches.get(shop).food, ...[...route(shop)].sort()]);
      groups.set(key, [...(groups.get(key) ?? []), shop]);
    }
    const posts = [...groups].map(([key, shops]) => {
      const [kind, food] = JSON.parse(key);
      return {
        shop: shops[0],
        ...failingAlert(
          kind,
          shops.map((shop) => watches.get(shop).name),
          food,
          origin,
        ),
      };
    });
    for (const { shop, kind } of news)
      log.info(kind === "back" ? "friend-told-working" : "friend-told-failing", { user: entry.id, shop, kind });
    await notifier.send(
      posts.map((post) => post.embed),
      { buttons: posts.map((post) => post.button), shops: posts.map((post) => post.shop) },
    );
  }

  let nextRound = null;
  const interval = () => hostInterval([...users.values()].flatMap((entry) => entry.cfg?.shops ?? []));

  /** One cycle: one poll for every due user's jobs, then each user reads its own share. */
  async function cycle(now = Date.now()) {
    reload();
    // What a place is owed goes again at the start of every round, for every
    // friend with somewhere to send, due or not and whatever the sites answer,
    // holding this round back in no way.
    for (const entry of users.values())
      entry.notifier?.retry().catch((err) => log.error("owed-not-sent", { user: entry.id, error: String(err) }));
    const due = [...users.values()]
      .filter((entry) => entry.watcher && entry.nextAt <= now)
      .map((entry) => {
        try {
          return { entry, jobs: entry.watcher.jobs(now) };
        } catch (error) {
          return { entry, jobs: [], error };
        }
      });
    const results = await poll(
      due.flatMap(({ jobs }) => jobs),
      { now, retryAt, log },
    );
    let next = 0;
    await Promise.allSettled(
      due.map(async ({ entry, jobs, error }) => {
        const own = results.slice(next, (next += jobs.length));
        const { watcher } = entry;
        let result = null;
        let at;
        let failed;
        try {
          if (error) throw error;
          try {
            result = await watcher.interpret(jobs, own, now);
          } finally {
            failed = sights(entry, jobs, own, result, (at = Date.now()), 2 * interval());
          }
          await watcher.handle(result.found);
          // After the round's alerts and state are on disk: see routedNotifier.
          try {
            entry.holding.save();
          } catch (err) {
            log.error("held-not-saved", { user: entry.id, error: err.code ?? err.message });
          }
          entry.backoff = 0;
          // No date of the list is in range: nothing to ask, so nothing checked or failed.
          entry.idle = result.empty ? { text: entry.text } : null;
          if (result.empty) entry.failure = null;
          // Only answers received count: a request deferred for a provider's
          // Retry-After came back null and checked nothing, and a round whose
          // only answers failed is a failure.
          const answered = own.filter((r) => r?.status === "fulfilled").length;
          if (answered) {
            entry.check = { at, text: entry.text, partial: answered < jobs.length };
            entry.failure = null;
          } else if (result.failures.length) {
            entry.failure = { text: entry.text };
          }
        } catch (err) {
          entry.failure = { text: entry.text };
          entry.backoff = nextBackoff(entry.backoff, err);
          entry.nextAt = Date.now() + entry.backoff;
          await watcher.checkFailed(err, entry.backoff);
        }
        // A friend revoked while this cycle ran hears nothing more.
        if (failed && fs.existsSync(path.join(entry.dir, "user.json"))) await tell(entry, failed);
      }),
    );
  }

  return {
    cycle,
    /**
     * What the page says of `id`'s checks against their config `text` now:
     * the last cycle that got answers (`at`, and `partial` when some requests
     * went unanswered), whether that was of an older list (`stale`),
     * whether a later check of this same list failed, and whether this list
     * last had no date in range to ask about (`idle`).
     */
    lastCheck(id, text) {
      const entry = users.get(id);
      const check = entry?.check ?? null;
      return {
        check,
        stale: Boolean(check) && check.text !== text,
        failed: entry?.failure?.text === text,
        idle: entry?.idle?.text === text,
      };
    },
    /**
     * What `id`'s watch `shop` (as their list holds it now) last saw, or null:
     * only a sight of this exact version, never of the watch before an edit.
     * `old` when it is older than two pauses between rounds.
     */
    sight(id, shop) {
      const sight = users.get(id)?.sights.get(watchKey(shop));
      return sight ? { ...sight, old: Boolean(sight.at) && Date.now() - sight.at > 2 * interval() } : null;
    },
    /** The pause between rounds now, in ms: how old a friend's page may get before it asks again. */
    get interval() {
      return interval();
    },
    /** When the next round starts, or null while one runs: a watch saved now is first checked then. */
    get nextRound() {
      return nextRound;
    },
    /**
     * Cycle, pausing the interval after each, until a cycle throws: one user's
     * failure never does, so one that does (an unreadable data directory) ends
     * the loop for the process to exit on.
     */
    async run() {
      for (;;) {
        nextRound = null;
        await cycle();
        const pause = interval();
        nextRound = Date.now() + pause;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    },
  };
}
