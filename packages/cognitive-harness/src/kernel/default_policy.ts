import type { Policy } from "../layered_orchestration_contract.ts";

export const defaultPolicy: Policy = {
  use: {},
  flow: { onSettle: "inherit" },
};
