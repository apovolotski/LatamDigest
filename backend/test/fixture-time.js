// Node's process start is stable across async work and repeated fixture calls.
// Use a scoped Date mock as well when production code must see this same instant.
export const fixtureNow = Math.trunc(performance.timeOrigin);
