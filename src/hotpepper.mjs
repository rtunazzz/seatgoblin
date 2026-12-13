// Hot Pepper provider: the calendar client (hotpepper-client.mjs) watches
// availability; the read-only operations live in hotpepper-catalogue.mjs.
export {
  availability,
  createContext,
  parseCalendar,
  parseSeats,
  parseShop,
  parseTimes,
  shopUrl,
  timezone,
} from "./hotpepper-client.mjs";
export { operations } from "./hotpepper-catalogue.mjs";

export const label = "Hot Pepper";
export const hosts = /(^|\.)hotpepper\.jp$/i;
export const features = {};
