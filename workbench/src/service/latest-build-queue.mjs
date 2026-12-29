export class LatestBuildQueue {
  constructor() {
    this.states = new Map();
  }

  request(projectId, { digest, run }) {
    if (typeof run !== "function") throw new Error("A build runner is required.");
    let state = this.states.get(projectId);
    if (!state) {
      state = { generation: 0, completedGeneration: 0, pending: null, running: false, waiters: [] };
      this.states.set(projectId, state);
    }
    const generation = ++state.generation;
    state.pending = { generation, digest, run };
    const result = new Promise((resolve, reject) => state.waiters.push({ generation, resolve, reject }));
    if (!state.running) void this.#drain(projectId, state);
    return result;
  }

  status(projectId) {
    const state = this.states.get(projectId);
    if (!state) return { running: false, generation: 0, completedGeneration: 0, pending: false };
    return {
      running: state.running,
      generation: state.generation,
      completedGeneration: state.completedGeneration,
      pending: Boolean(state.pending)
    };
  }

  async #drain(projectId, state) {
    state.running = true;
    try {
      while (state.pending) {
        const current = state.pending;
        state.pending = null;
        try {
          const value = await current.run({ generation: current.generation, digest: current.digest });
          state.completedGeneration = current.generation;
          const completed = state.waiters.filter((waiter) => waiter.generation <= current.generation);
          state.waiters = state.waiters.filter((waiter) => waiter.generation > current.generation);
          for (const waiter of completed) waiter.resolve({ ...value, requestedGeneration: waiter.generation, completedGeneration: current.generation, superseded: waiter.generation !== current.generation });
        } catch (error) {
          state.completedGeneration = current.generation;
          const failed = state.waiters.filter((waiter) => waiter.generation <= current.generation);
          state.waiters = state.waiters.filter((waiter) => waiter.generation > current.generation);
          for (const waiter of failed) waiter.reject(error);
        }
      }
    } finally {
      state.running = false;
      if (state.pending) void this.#drain(projectId, state);
    }
  }
}

