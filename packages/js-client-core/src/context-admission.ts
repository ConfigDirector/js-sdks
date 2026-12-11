import { admitContext } from "@shared/context-kind";
import { firstSizeLimitPassedBy } from "@shared/context-size-limits";
import type { ContextSizeLimitReason } from "@shared/telemetry/telemetry-events";
import type { ConfigDirectorContext } from "./types";

type ClientContextAdmission =
  | { outcome: "admitted"; context: ConfigDirectorContext | undefined }
  | { outcome: "invalid kind"; kindSample: string }
  | { outcome: "over a size limit"; reason: ContextSizeLimitReason };

export const admitClientContext = (context: ConfigDirectorContext | undefined): ClientContextAdmission => {
  const kindAdmission = admitContext(context);
  if (kindAdmission.outcome === "ignored") {
    return { outcome: "invalid kind", kindSample: kindAdmission.kindSample };
  }
  const passedSizeLimit = firstSizeLimitPassedBy(context);
  if (passedSizeLimit !== undefined) {
    return { outcome: "over a size limit", reason: passedSizeLimit };
  }
  return { outcome: "admitted", context };
};
