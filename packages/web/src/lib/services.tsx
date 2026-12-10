import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { createApi, createSocket, socketUrl, type Api, type TutorSocket } from "./api.js";

export interface Services {
  api: Api;
  socket: TutorSocket;
}

let defaults: Services | null = null;
/** The real API and socket for the page's origin, created on first use. */
function defaultServices(): Services {
  defaults ??= { api: createApi(), socket: createSocket(socketUrl()) };
  return defaults;
}

const ServicesContext = createContext<Services | null>(null);

/** Overrides the API and socket (tests); without it, views use the page's own server. */
export const ServicesProvider = ServicesContext.Provider;

export function useServices(): Services {
  return useContext(ServicesContext) ?? defaultServices();
}
