import { createContextInsightEnvironmentAtoms } from "@t3tools/client-runtime/state/context-insight";

import { connectionAtomRuntime } from "../connection/runtime";

export const contextInsightEnvironment =
  createContextInsightEnvironmentAtoms(connectionAtomRuntime);
