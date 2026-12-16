/** An amount as alerts and pages write it: "89 Kč", "¥12,000", or the bare amount when its currency isn't known. */
export function money(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n) || !/^[A-Z]{3}$/.test(currency ?? "")) return String(amount);
  if (currency === "CZK") return `${Math.round(n * 100) / 100} Kč`;
  return n.toLocaleString("en-US", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

export const crowns = (amount) => money(amount, "CZK");
