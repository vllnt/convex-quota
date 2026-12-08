import idempotency from "@vllnt/convex-idempotency/convex.config";
import { defineApp } from "convex/server";

import component from "../../src/component/convex.config";

const app = defineApp();
app.use(component);
app.use(component, { name: "secondary" });
app.use(idempotency);

export default app;
