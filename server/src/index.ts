import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { config } from "./config.js";

serve({ fetch: createApp().fetch, port: config.port }, (info) =>
  console.log(`Remindful API listening on :${info.port}`));
