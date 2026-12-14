import type { ConfigDirectorContext } from "./types";

export const sentContextOf = (context: ConfigDirectorContext): ConfigDirectorContext => ({
  id: context.id,
  kind: context.kind,
  name: context.name,
  traits: context.traits,
  anonymous: context.anonymous,
});
