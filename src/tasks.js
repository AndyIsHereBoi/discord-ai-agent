const tasks = new Map();

export const isRunning = (channelId) => tasks.has(channelId);

export const getTask = (channelId) => tasks.get(channelId) ?? null;

export const startTask = (channelId, { controller, kind = "prompt", messageId = null }) => {
  const existing = tasks.get(channelId);
  if (existing) {
    const age = Date.now() - existing.startedAt;
    if (age < 15 * 60 * 1000) return false;
    // Recover from a wedged task instead of blocking the channel forever.
    existing.controller.abort();
    tasks.delete(channelId);
  }
  tasks.set(channelId, { controller, kind, messageId, startedAt: Date.now() });
  return true;
};

export const setTaskMessageId = (channelId, messageId) => {
  const task = tasks.get(channelId);
  if (task) task.messageId = messageId;
};

export const setCancelHandler = (channelId, handler) => {
  const task = tasks.get(channelId);
  if (task) task.cancel = handler;
};

export const stopTask = async (channelId) => {
  const task = tasks.get(channelId);
  if (!task) return false;
  task.controller.abort();
  task.stopped = true;
  if (typeof task.cancel === "function") {
    await task.cancel();
  }
  return true;
};

export const finishTask = (channelId) => {
  const task = tasks.get(channelId);
  tasks.delete(channelId);
  return task ?? null;
};
