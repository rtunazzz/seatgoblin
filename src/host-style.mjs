// The hosted pages' one stylesheet: a quiet iOS look in the system font, glass
// only on the floating controls (the tab bar, the + button and a pushed
// screen's back button), solid where the friend asks for less transparency or
// more contrast. One colour, one variable: the dark scheme only redefines them.
// Nothing that is an ancestor of a backdrop-filter element may carry opacity,
// filter, a mask or a view-transition-name: any of them cancels the blur.
export const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--group:#f2f2f7;--card:#fff;--text:#0b0b0c;--muted:#66666c;--hair:rgba(60,60,67,.2);--fill:rgba(118,118,128,.13);--accent:#0c6b3b;--on-accent:#fff;--low:#b23a00;--danger:#c0271b;
--glass:rgba(255,255,255,.7);--rim:rgba(255,255,255,.9);--edge:rgba(0,0,0,.08);--drop:0 8px 32px rgba(0,0,0,.16),0 1px 3px rgba(0,0,0,.08);--lens:rgba(0,0,0,.075);--solid:#fff;--chosen:var(--text);--on-chosen:var(--bg);
--track:rgba(120,120,128,.16);--switch:#23874f;--ease:cubic-bezier(.32,.72,0,1)}
@media (prefers-color-scheme:dark){:root{--bg:#000;--group:#000;--card:#1c1c1e;--text:#fff;--muted:#9d9da5;--hair:rgba(120,120,130,.38);--fill:rgba(118,118,128,.28);--accent:#63d992;--on-accent:#04220f;--low:#ff9f5a;--danger:#ff7b6e;
--glass:rgba(30,30,32,.62);--rim:rgba(255,255,255,.28);--edge:rgba(0,0,0,.6);--drop:0 8px 32px rgba(0,0,0,.5);--lens:rgba(255,255,255,.14);--solid:#1c1c1e;--track:rgba(120,120,128,.36);--switch:#2f9e5f}
.map .leaflet-tile-pane{filter:brightness(.6) contrast(1.2) saturate(.6)}
html:not(.grouped){--raised:var(--card)}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
/* A plain page is white; a grouped one (alerts, forms) grey under white boxes. --raised is a box on either. */
html{--page:var(--bg);--raised:var(--group);-webkit-text-size-adjust:100%;background:var(--page)}html.grouped{--page:var(--group);--raised:var(--card)}
body{margin:0;color:var(--text);font:400 17px/22px -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,"Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased}
h1,h2,h3,p,ul,ol,dl,dd{margin:0;padding:0}
a{color:var(--accent);text-decoration:none}p a,li>a:not([class]),.foot a,.note a{text-decoration:underline;text-underline-offset:2px}
button,input,select{font:inherit;color:inherit}button{cursor:pointer;touch-action:manipulation}button:disabled{cursor:default;opacity:.6}
/* Focus takes the shape of what is focused; a row inside a clipped box is ringed inside it. */
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}dialog:focus{outline:none}
.r:focus-visible{outline-offset:-3px;border-radius:20px}.edit:focus-visible{border-radius:6px}.item:focus-visible,.hero:focus-visible{border-radius:16px}
.num{font-variant-numeric:tabular-nums}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
[hidden]{display:none!important}
.app{max-width:520px;margin:0 auto;min-height:100dvh;padding:calc(env(safe-area-inset-top) + 8px) 0 calc(env(safe-area-inset-bottom) + 48px)}
.app.docked{padding-bottom:calc(env(safe-area-inset-bottom) + 112px)}.app.pushed{padding-top:calc(env(safe-area-inset-top) + 60px)}

.glass{background:var(--glass);-webkit-backdrop-filter:blur(18px) saturate(180%);backdrop-filter:blur(18px) saturate(180%);box-shadow:inset 0 .75px 0 var(--rim),inset 0 0 0 .5px color-mix(in srgb,var(--rim) 45%,transparent),0 0 0 .5px var(--edge),var(--drop)}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){.glass{background:var(--solid);-webkit-backdrop-filter:none;backdrop-filter:none}.bar::before{background:var(--page)!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;-webkit-mask:none!important;mask:none!important}}

/* The large title hands over to a small one as it scrolls away. */
.bar{position:fixed;z-index:4;inset:0 0 auto;height:calc(env(safe-area-inset-top) + 48px);padding-top:env(safe-area-inset-top);display:grid;place-items:center;pointer-events:none}
.bar::before{content:"";position:absolute;inset:0 0 -18px;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);background:linear-gradient(var(--page) 25%,transparent);-webkit-mask:linear-gradient(#000 55%,transparent);mask:linear-gradient(#000 55%,transparent);opacity:0;transition:opacity .2s}
.bar span{position:relative;max-width:calc(100% - 140px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;opacity:0;transform:translateY(6px);transition:opacity .2s,transform .3s var(--ease)}
.scrolled .bar::before{opacity:1}.scrolled .bar span{opacity:1;transform:none}
.back{position:fixed;z-index:5;top:calc(env(safe-area-inset-top) + 4px);left:max(12px,env(safe-area-inset-left),calc(50% - 252px));width:44px;height:44px;border-radius:22px;display:grid;place-items:center;color:var(--text)}
.title{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 20px 14px}
h1{font-size:34px;line-height:41px;font-weight:700;letter-spacing:-.4px;overflow-wrap:anywhere}
.pushed h1{font-size:28px;line-height:34px;letter-spacing:-.3px}
.mark{width:38px;height:38px;border-radius:50%;background:#10231a;overflow:hidden;flex:none}.mark svg{display:block;width:34px;margin:13px auto 0}
.checked{margin:-8px 20px 16px}
h2{font-size:22px;line-height:28px;font-weight:700;letter-spacing:-.2px;overflow-wrap:anywhere}
.sub,.muted{font-size:15px;line-height:20px;color:var(--muted)}
.sec{padding:0 20px;scroll-margin-top:64px}.sec+.sec{margin-top:36px}.sec.rest{margin-top:34px}
.top2{display:flex;justify-content:space-between;align-items:baseline;gap:16px}.top2 h2{min-width:0}
.edit{flex:none;position:relative;font-weight:400}.edit::after{content:"";position:absolute;inset:-11px -12px}
.wrap{padding:0 20px}

.chips{display:flex;gap:8px;padding:0 20px 20px;overflow-x:auto;scrollbar-width:none}.chips::-webkit-scrollbar{display:none}
.chip{flex:none;display:flex;align-items:center;height:36px;max-width:220px;padding:0 15px;border-radius:18px;background:var(--fill);color:var(--text);font-size:15px;font-weight:500;position:relative;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.chip::after{content:"";position:absolute;inset:-4px 0}
.chip[aria-current=true]{background:var(--text);color:var(--bg)}

/* Food leads with the photo, the price and when pickup ends. */
.photo{position:relative;display:block;overflow:hidden;background:var(--fill);color:var(--muted)}
.photo .ph{position:absolute;inset:0;margin:auto;opacity:.6}.photo img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover;-webkit-user-drag:none}
.hero{display:block;margin-top:14px;color:var(--text)}.hero .photo{aspect-ratio:16/10;border-radius:20px}.hero .line{margin-top:12px}
.line{display:grid;grid-template-columns:minmax(0,1fr) auto;column-gap:16px;align-items:baseline}
.line strong{font-weight:600;letter-spacing:-.1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.line .price{font-weight:600;text-align:right}
.line .sub{grid-column:1}.line s{text-align:right;font-size:15px;color:var(--muted)}
.low{color:var(--low);white-space:nowrap}
.list{list-style:none;margin-top:8px}
.item{display:flex;align-items:center;gap:14px;padding:12px 0;color:var(--text)}
.item .photo{flex:none;width:76px;height:76px;border-radius:14px}
.item .line{flex:1;min-width:0}.item strong,.hero strong{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
a.hero,a.item,a.next,a.r,a.time,a.chip{transition:opacity .15s}a.hero:active,a.item:active,a.r:active,a.time:active,a.chip:active{opacity:.55}a.next:active{opacity:.75}
.list li+li .item{position:relative}.list li+li .item::before{content:"";position:absolute;top:0;left:90px;right:0;height:.5px;background:var(--hair)}
.state{margin-top:10px;padding-top:12px;border-top:.5px solid var(--hair);color:var(--muted)}.state.first{border:0;padding-top:0;margin-top:8px}
.more{margin-top:8px}.more a{display:inline-flex;align-items:center;min-height:44px}

/* Tables lead with the day and time. */
.next{display:block;padding:20px 22px 18px;border-radius:24px;background:#10291c;color:#fff}
.next .when{display:block;font-weight:500;color:#b9d3c4}.next b{display:block;margin:2px 0 16px -2px;font-size:68px;line-height:72px;font-weight:600;letter-spacing:-2.5px}
.who{display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:15px;line-height:20px;color:#b9d3c4}.who>span{min-width:0}.who strong{display:block;font-size:17px;line-height:22px;font-weight:600;color:#fff;overflow-wrap:anywhere}
.who em{flex:none;font-style:normal;font-size:15px;font-weight:600;line-height:36px;padding:0 20px;border-radius:18px;background:#fff;color:#10291c}
.fresh{padding:10px 2px 0}.rest>.sub{margin-top:1px}
.days{list-style:none;margin-top:10px}.days li{display:flex;align-items:flex-start;gap:8px;padding:12px 0;border-top:.5px solid var(--hair)}.days li>span{flex:none;min-width:88px;white-space:nowrap;line-height:40px;font-weight:500}.days li>div{display:flex;flex-wrap:wrap;gap:8px;min-width:0}
.time{display:inline-flex;align-items:center;gap:6px;height:40px;padding:0 13px;border-radius:12px;background:var(--fill);color:var(--accent);font-weight:600;position:relative}.time::after{content:"";position:absolute;inset:-4px 0}.time small{font-size:13px;font-weight:500;color:var(--muted)}

/* Boxes of rows, as iOS groups settings. */
.gs{padding:0 16px}.gs+.gs{margin-top:28px}
.gs h3,.label,legend{display:block;padding:0 16px 8px;font-size:15px;line-height:20px;font-weight:600;color:var(--muted)}
.box{list-style:none;background:var(--raised);border-radius:24px;overflow:hidden}
.r{position:relative;display:flex;align-items:center;gap:12px;min-height:52px;padding:11px 16px;color:var(--text)}
.box li{position:relative}.box li+li::before{content:"";position:absolute;top:0;left:16px;right:16px;height:.5px;background:var(--hair)}
.r .t{flex:1;min-width:0;overflow-wrap:anywhere}.r .t .sub{display:block}.r .ch{flex:none;color:var(--muted);opacity:.6}.r .go{flex:none;font-size:15px;color:var(--muted)}
.gs .foot{padding:8px 16px 0;font-size:13px;line-height:18px;color:var(--muted)}
button.r{width:100%;border:0;background:none;text-align:left;color:var(--accent)}.r.danger{color:var(--danger)}.warn{color:var(--danger)!important}
/* A row with a switch: its name opens its screen; the switch, 44 px tall, flips it. Swiped left it shows Remove, as a list row does on an iPhone: the row scrolls sideways and snaps, with no script. */
.swipe{display:flex;overflow-x:auto;overscroll-behavior-x:contain;scroll-snap-type:x mandatory;scrollbar-width:none}.swipe::-webkit-scrollbar{display:none}
.sr{display:flex;align-items:center}.sr .r{flex:1;min-width:0}.sr>.swipe{flex:1;min-width:0}
.front{flex:none;width:100%;display:flex;align-items:center;scroll-snap-align:start}.swf{flex:none;padding:0 12px 0 4px}
.rm{position:relative;flex:none;display:flex;scroll-snap-align:end}.del:focus-visible{outline-color:#fff;outline-offset:-4px}.del{min-width:92px;padding:0 20px;border:0;background:#c0271b;color:#fff;font-weight:600}
.sw{position:relative;display:block;width:64px;height:44px;padding:0;border:0;background:none}
.sw::before{content:"";position:absolute;left:1px;right:1px;top:8px;height:28px;border-radius:14px;background:var(--track);transition:background .25s}
.sw::after{content:"";position:absolute;top:10px;left:3px;width:37px;height:24px;border-radius:12px;background:#fff;box-shadow:0 2px 4px rgba(0,0,0,.18),0 0 0 .5px rgba(0,0,0,.06);transition:transform .3s var(--ease)}
.sw[aria-checked=true]::before{background:var(--switch)}.sw[aria-checked=true]::after{transform:translateX(21px)}
.sw:focus-visible{outline:none}.sw:focus-visible::before{outline:2px solid var(--accent);outline-offset:2px}
@media (prefers-contrast:more){.sw::before{box-shadow:inset 0 0 0 1px var(--muted)}}
/* Choices stand apart, each its own rounded box, so a press or a ring never meets another. */
.choices{list-style:none;display:grid;gap:10px}
.choices .r{gap:14px;padding:16px;border-radius:20px;background:var(--raised)}.choices .r:focus-visible{outline-offset:2px}
.choices .full{color:var(--muted)}
.icn{flex:none;width:36px;height:36px;border-radius:50%;background:var(--fill);display:grid;place-items:center;color:var(--accent)}
.card{padding:18px;border-radius:24px;background:var(--raised)}.card>strong{display:block;font-size:17px;font-weight:600}.card>p{margin-top:4px}.card .btn{margin-top:14px}
.wrap>.card,.tabview>.card,.tabview>.toast,.home>.card{margin:0 16px 20px}
/* Asked only where the page's script finds notifications can work. */
.ask{display:none}.can-ask .ask{display:block}
.two{display:flex;flex-direction:column;align-items:center;gap:2px;margin-top:14px}.two .btn{margin:0}.two .quiet{padding:0 12px}
.top2+.sub .to{display:block;margin-top:2px}
.toast{padding:12px 16px;border-radius:16px;background:var(--raised);font-size:15px;line-height:20px;font-weight:500}
/* A notice with one action at its end: Undo, Resume. */
.toast.act{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:2px;padding-bottom:2px}.act span{min-width:0;overflow-wrap:anywhere}.act button{flex:none}.sec .act{margin-top:12px}.pushed .toast,.alerts .toast{margin:0 0 16px}
.empty{padding:8px 20px 0}.empty>*+*{margin-top:12px}.empty .choices{margin-top:18px}.empty .btn{margin-top:20px}

/* Buttons: one filled, the others quiet. */
.btn,.primary{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:52px;margin-top:20px;padding:8px 20px;border:0;border-radius:26px;background:var(--accent);color:var(--on-accent);font-size:17px;font-weight:600;text-align:center;text-decoration:none}
.btn:active,.primary:active{opacity:.7}
.outline{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border:0;border-radius:22px;background:var(--fill);color:var(--accent);font-weight:600;text-decoration:none}
.outline.wide,.locate{display:flex;width:100%;min-height:50px;border-radius:25px;margin-top:12px}
.quiet,.stop{display:inline-flex;align-items:center;min-height:44px;padding:0;border:0;background:none;color:var(--accent);font-weight:500;text-decoration:none;border-radius:8px}
.stop{display:flex;justify-content:center;width:100%;margin-top:8px;color:var(--danger)}

.lead{margin:0 0 16px;color:var(--muted)}.gap{margin-top:10px}.later{margin-top:28px}
.note{margin-top:32px;color:var(--muted);font-size:15px;line-height:20px}.now{font-weight:600}
.error{margin:6px 0 0;color:var(--danger);font-weight:500;font-size:15px;line-height:20px}.error.top-error{margin:0 0 16px}
[aria-invalid=true]{box-shadow:inset 0 0 0 2px var(--danger)!important}[aria-invalid=true]:focus-visible{outline-color:var(--danger);box-shadow:inset 0 0 0 .5px var(--hair)!important}
.site{overflow-wrap:anywhere}.site a{text-decoration:none}

/* Forms: fields on boxes, choices as chips. */
.fields{display:flex;flex-direction:column;gap:26px}
fieldset{margin:0;padding:0;border:0;min-width:0}
.input,select{display:block;width:100%;height:50px;padding:0 16px;border:0;border-radius:14px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair);font-size:17px}
.input::placeholder{color:var(--muted)}
select{appearance:none;-webkit-appearance:none;padding-right:44px;text-overflow:ellipsis;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(-45deg,transparent 50%,var(--muted) 50%);background-position:right 22px top 22px,right 16px top 22px;background-size:6px 6px;background-repeat:no-repeat}
.pills{display:grid;gap:8px}.c2{grid-template-columns:repeat(2,minmax(0,1fr))}.c3{grid-template-columns:repeat(3,minmax(0,1fr))}.c4{grid-template-columns:repeat(4,minmax(0,1fr))}.c5{grid-template-columns:repeat(5,minmax(0,1fr))}.c7{grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}
.pill{position:relative}.pill input{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.pill span{display:flex;align-items:center;justify-content:center;gap:3px;min-height:44px;padding:0 4px;border-radius:22px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair);font-size:15px;font-weight:500;text-align:center;line-height:1.15;cursor:pointer}
.pill input:checked+span{background:var(--chosen);color:var(--on-chosen);box-shadow:none;font-weight:600}
.pill input:checked+span::before{content:"✓";content:"✓" / "";flex:none}
.pill input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
.custom{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}.custom label{font-size:15px;color:var(--muted)}.custom .input{margin-top:6px;color:var(--text)}
.custom.one{grid-template-columns:minmax(0,1fr)}
fieldset:has(input[value=custom]:not(:checked)) .custom,fieldset:has(input[value=chosen]:not(:checked)) .custom,fieldset:has(input[value=chosen]:checked) .usual{display:none}
/* Certain dates: their own fieldset, a list or a range; a list is its days, so Days goes. */
form:has(input[name=ahead][value=dates]:not(:checked)) .dates,.dates:has(input[value=list]:checked) .range,.dates:has(input[value=range]:checked) .list,form:has(input[name=ahead][value=dates]:checked):has(input[name=span][value=list]:checked) .days-f{display:none}
.custom.one>.muted{margin-top:-2px}
.send-to .results{margin-top:12px}.custom label.pill{font-size:inherit;color:var(--text)}
.stepper{display:flex;align-items:center;justify-content:space-between;gap:8px}.stepper .label{padding-bottom:0}
.stepper span{display:flex;align-items:center;gap:8px}
.stepper button{width:44px;height:44px;border:0;border-radius:22px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair);font-size:24px;line-height:1}
/* With the script, − and + replace the field's own arrows. */
.stepper:has(button:not([hidden])) input{-webkit-appearance:none;appearance:textfield}.stepper:has(button:not([hidden])) input::-webkit-inner-spin-button,.stepper:has(button:not([hidden])) input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.stepper input{width:64px;height:44px;border:0;border-radius:14px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair);text-align:center;font-size:20px;font-weight:600}
.sentence{margin:26px 0 0;padding-top:16px;border-top:.5px solid var(--hair);font-weight:500}
.next-step{margin-top:20px;color:var(--muted);font-size:15px}
.sentence+.primary,.next-step+.primary{margin-top:14px}
details{margin-top:14px}summary{display:flex;align-items:center;min-height:44px;padding:6px 0;color:var(--accent);font-weight:500;cursor:pointer;border-radius:8px}
.help>details{margin:0 0 0 14px;padding-left:12px;border-left:2px solid var(--hair)}.help>details summary{font-weight:400}
.combo{position:relative}
.combo ul{list-style:none;margin:6px 0 0;padding:4px;border-radius:14px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair)}
.combo li{padding:11px 12px;min-height:44px;border-radius:10px;cursor:pointer}
.combo li[aria-selected=true]{background:var(--chosen);color:var(--on-chosen)}
.credit{display:block;margin:6px 4px 2px;font-size:13px;color:var(--muted)}
.results{display:flex;flex-direction:column;gap:8px;margin:0 0 6px}
.results .pill span{justify-content:flex-start;padding:10px 16px;min-height:52px;border-radius:16px;font-size:16px;text-align:left}
.area-map{margin:12px 0 16px}
.map{height:min(60vw,280px);border-radius:16px;isolation:isolate;background:var(--fill)}
.map .area{stroke:var(--accent);stroke-width:3;fill:var(--accent);fill-opacity:.12}.map .you{stroke:var(--card);stroke-width:3;fill:var(--text);fill-opacity:1}
.handle{touch-action:none;cursor:grab}.handle::after{content:"";position:absolute;inset:9px;border-radius:50%;background:var(--accent);border:4px solid var(--card);box-shadow:0 1px 4px #0008}
.area-map p{display:flex;justify-content:space-between;flex-wrap:wrap;gap:0 12px;margin-top:4px}.area-map .credit{margin:0}

/* The alerts screen; numbered steps, the guide's and ntfy's. */
.alerts h2{margin:0 0 12px}
.guide{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:36px}
.guide .head{display:flex;gap:12px;align-items:flex-start}
.guide .n{flex:none;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--fill);font-size:15px;font-weight:600}
.guide .muted{margin-top:4px}.guide .not-yet .do,.guide .not-yet .n{color:var(--muted)}
.channel{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin-top:10px}
.channel code{align-self:stretch;padding:12px 14px;border-radius:14px;background:var(--raised);box-shadow:inset 0 0 0 .5px var(--hair);overflow-wrap:anywhere;font:inherit;font-size:15px;user-select:all;-webkit-user-select:all}
.fixes{margin:8px 0 0;padding-left:20px;display:flex;flex-direction:column;gap:6px}
.phones{margin-top:28px}
/* A button named in a sentence: its drawing sits in the line, its words in bold. */
.key{font-weight:600;white-space:nowrap}.key .glyph{margin-right:4px;vertical-align:-4px}.key[role=img] .glyph{margin:0 1px}
.do{font-size:18px;line-height:28px}
.here{margin-top:4px}.here .primary{margin-top:16px}
.panel{margin:0 0 24px}.alerts .box.acts{margin-top:8px}.alerts .box.acts+.box.acts{margin-top:28px}.r .new{color:var(--accent)}.alerts .lead code{font-size:15px}
.qr-box{width:min(100%,232px);margin:4px 0 14px;padding:10px;border-radius:16px;background:#fff}.qr{display:block;width:100%;height:auto}
.alerts code{font-size:15px}

/* Short screens of their own: signed out, a dead link, a switch. */
.plain{display:flex;flex-direction:column;align-items:center;text-align:center;padding:12vh 28px 0}.plain .mark{width:64px;height:64px}.plain .mark svg{width:58px;margin-top:22px}
.plain h1{margin-top:22px;font-size:28px;line-height:34px}.plain .sub{margin-top:8px;max-width:30em}.plain>p:not(.sub){margin-top:16px;max-width:30em}.plain .btn{max-width:360px}.plain .note{margin-top:20px}.plain form{align-self:stretch;display:flex;justify-content:center}.plain .quiet{margin-top:8px}

/* The floating tab bar and +, and the fade that keeps content from showing through around them. */
.dock{position:fixed;z-index:5;left:0;right:0;bottom:max(14px,calc(env(safe-area-inset-bottom) - 8px));display:flex;gap:8px;justify-content:center;padding:0 max(16px,env(safe-area-inset-left));pointer-events:none}.dock>*{pointer-events:auto}
.dock::before{content:"";position:absolute;inset:-28px 0 -40px;background:linear-gradient(transparent,color-mix(in srgb,var(--page) 62%,transparent) 45%,var(--page));pointer-events:none}
.tabs{position:relative;flex:1;max-width:300px;display:grid;grid-template-columns:repeat(3,1fr);padding:4px;border-radius:31px}
.lens{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px)/3);border-radius:27px;background:var(--lens);transition:transform .42s var(--ease)}
.tabs[data-at="1"] .lens{transform:translateX(100%)}.tabs[data-at="2"] .lens{transform:translateX(200%)}.tabs[data-at="-1"] .lens{display:none}
.tab{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;height:54px;border-radius:27px;color:var(--text);font-size:11px;line-height:13px;font-weight:500}.tab[aria-current]{color:var(--accent);font-weight:600}
.tab .dot{position:absolute;top:8px;left:calc(50% + 7px);width:9px;height:9px;border-radius:50%;background:var(--low);box-shadow:0 0 0 2px var(--solid)}
.add{flex:none;width:62px;height:62px;border-radius:31px;display:grid;place-items:center;color:var(--text);transition:transform .3s var(--ease)}.add:active{transform:scale(1.08)}

/* Sheets: they rise from the bottom and follow a finger down. */
dialog{position:fixed;inset:auto 0 0;width:min(calc(100% - 16px),504px);max-width:none;max-height:calc(100dvh - 60px);margin:0 auto max(8px,env(safe-area-inset-bottom));padding:0;border:0;border-radius:36px;background:var(--card);color:var(--text);overflow:hidden auto;overscroll-behavior:contain}
dialog .grab,dialog .photo{touch-action:none}
.grab::before{content:"";position:absolute;inset:-14px -40px}
dialog::backdrop{background:rgba(0,0,0,.4);animation:dim .3s}@keyframes dim{from{opacity:0}}dialog.leaving::backdrop{opacity:0;transition:opacity .25s}
.grab{position:absolute;z-index:1;top:8px;left:50%;width:36px;height:5px;margin-left:-18px;border-radius:3px;background:rgba(127,127,132,.6)}
#offer-sheet .photo{height:250px}@media (max-height:700px){#offer-sheet .photo{height:160px}}@media (max-height:500px){#offer-sheet .photo{height:96px}}#offer-sheet .grab{background:rgba(255,255,255,.85);box-shadow:0 0 3px rgba(0,0,0,.3)}
.sheet{padding:22px 22px 18px}.sheet.top{padding-top:34px}
.facts{margin:18px 0 20px}.facts div{display:flex;justify-content:space-between;gap:16px;padding:11px 0;border-top:.5px solid var(--hair)}.facts dt{color:var(--muted)}.facts dd{font-weight:500;text-align:right}.facts s{color:var(--muted);font-weight:400;margin-right:6px}
.sheet .btn{margin-top:0}
#add-sheet .sheet{padding:32px 18px 18px}#add-sheet h2{padding:0 4px}#add-sheet .choices{margin-top:18px}#add-sheet .r{background:var(--fill)}

@media (prefers-reduced-motion:reduce){*,::before,::after,::backdrop{animation:none!important;transition:none!important}}
/* Chips get too tight for their words and a checkmark below this: four go two to a row, five three, the days four; below 360, dates one to a row. */
@media (max-width:439px){.c4{grid-template-columns:repeat(2,minmax(0,1fr))}.c5{grid-template-columns:repeat(3,minmax(0,1fr))}.c7{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media (max-width:359px){.dates .custom{grid-template-columns:minmax(0,1fr)}.title,.sec,.chips,.wrap,.empty{padding-left:16px;padding-right:16px}.checked{margin-left:16px;margin-right:16px}.gs{padding:0 10px}h1{font-size:30px;line-height:36px}.next b{font-size:56px;line-height:62px}.dock{gap:6px;padding:0 10px}.add{width:56px;height:56px}.tab{height:50px}}
`;
