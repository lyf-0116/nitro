import { Cron } from "croner";
import { HTTPError } from "h3";
import type {
  NitroShutdownContext,
  Task,
  TaskContext,
  TaskEvent,
  TaskPayload,
  TaskResult,
} from "nitro/types";
import { useNitroApp, useNitroHooks } from "./app.ts";
import { scheduledTasks, scheduleRunner, tasks } from "#nitro/virtual/tasks";

/** @experimental */
export function defineTask<RT = unknown>(def: Task<RT>): Task<RT> {
  if (typeof def.run !== "function") {
    def.run = () => {
      throw new TypeError("Task must implement a `run` method!");
    };
  }
  return def;
}

const __runningTasks__: { [key: string]: Promise<TaskResult<any>> | undefined } = {};
let __shutdownWaitUntil__: NitroShutdownContext["waitUntil"] | undefined;

/** @experimental */
export async function runTask<RT = unknown>(
  name: string,
  { payload = {}, context = {} }: { payload?: TaskPayload; context?: TaskContext } = {}
): Promise<TaskResult<RT>> {
  const taskKey = getTaskKey(name, payload);
  if (__runningTasks__[taskKey]) {
    return __runningTasks__[taskKey];
  }

  if (!(name in tasks)) {
    throw new HTTPError({
      message: `Task \`${name}\` is not available!`,
      status: 404,
    });
  }

  if (!tasks[name].resolve) {
    throw new HTTPError({
      message: `Task \`${name}\` is not implemented!`,
      status: 501,
    });
  }

  const taskEvent: TaskEvent = { name, payload, context };
  const running = tasks[name].resolve().then((handler) => (handler as Task<RT>).run(taskEvent));
  __runningTasks__[taskKey] = running;
  __shutdownWaitUntil__?.(running.catch(() => {}));

  try {
    return await running;
  } finally {
    delete __runningTasks__[taskKey];
  }
}

/** @experimental */
export function startScheduleRunner({
  waitUntil,
}: {
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
} = {}): void {
  const cronJobs: Cron[] = [];
  useNitroHooks().hook("shutdown", ({ waitUntil, signal }) => {
    stopCronJobs(cronJobs);
    __shutdownWaitUntil__ = waitUntil;
    waitUntil(Promise.allSettled(Object.values(__runningTasks__)));
    signal.addEventListener("abort", warnRunningTasks, { once: true });
  });

  if (!scheduleRunner || !scheduledTasks || scheduledTasks.length === 0 || process.env.TEST) {
    return;
  }

  useNitroHooks().hook("close", () => stopCronJobs(cronJobs));

  for (const schedule of scheduledTasks) {
    cronJobs.push(
      new Cron(schedule.cron, async () => {
        try {
          await useNitroApp().ready;
        } catch {
          // Plugin initialization failed and was already reported
          return;
        }
        const payload: TaskPayload = {
          scheduledTime: Date.now(),
        };
        await Promise.all(
          schedule.tasks.map((name) =>
            runTask(name, {
              payload,
              context: { waitUntil },
            }).catch((error) => {
              console.error(`Error while running scheduled task "${name}"`, error);
            })
          )
        );
      })
    );
  }
}

/** @experimental */
export function getCronTasks(cron: string): string[] {
  return (scheduledTasks || []).find((task) => task.cron === cron)?.tasks || [];
}

/** @experimental */
export async function runCronTasks(
  cron: string,
  ctx: { payload?: TaskPayload; context?: TaskContext }
): Promise<PromiseSettledResult<TaskResult>[]> {
  await useNitroApp().ready;
  return Promise.allSettled(getCronTasks(cron).map((name) => runTask(name, ctx)));
}

function stopCronJobs(cronJobs: Cron[]): void {
  for (const job of cronJobs.splice(0)) {
    try {
      job.stop();
    } catch (error) {
      console.error("Error while stopping scheduled task", error);
    }
  }
}

function warnRunningTasks(): void {
  const names = [
    ...new Set(Object.keys(__runningTasks__).map((key) => key.split(TASK_KEY_SEPARATOR)[0])),
  ].map((name) => `\`${name}\``);
  if (names.length > 0) {
    console.warn(`[nitro] Tasks still running after the shutdown timeout: ${names.join(", ")}`);
  }
}

const TASK_KEY_SEPARATOR = "\0";

function getTaskKey(name: string, payload: TaskPayload): string {
  return `${name}${TASK_KEY_SEPARATOR}${stringifyTaskPayload(payload)}`;
}

function stringifyTaskPayload(payload: TaskPayload): string {
  if (!payload || typeof payload !== "object") {
    return JSON.stringify(payload) ?? "undefined";
  }
  const { scheduledTime: _scheduledTime, ...rest } = payload;
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(rest, (_key, value) => {
      if (value && typeof value === "object") {
        if (seen.has(value)) {
          return "[Circular]";
        }
        seen.add(value);
        if (Array.isArray(value)) {
          return value;
        }
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(record)
            .sort()
            .map((key) => [key, record[key]])
        );
      }
      return value;
    }) ?? "undefined"
  );
}
