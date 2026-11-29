import { defineTask } from "nitro/task";

const runs = new Map<string, number>();

export default defineTask({
  meta: {
    description: "Runs a task per tenant",
  },
  async run({ payload }) {
    const tenant = String(payload.tenant ?? "default");
    const run = (runs.get(tenant) ?? 0) + 1;
    runs.set(tenant, run);
    if (payload.wait) {
      await new Promise((resolve) => setTimeout(resolve, Number(payload.wait)));
    }
    return { result: { tenant, run } };
  },
});
