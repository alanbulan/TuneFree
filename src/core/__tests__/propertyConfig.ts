const seed = Number(process.env.PROPERTY_SEED ?? 20261206);
const numRuns = Number(process.env.PROPERTY_RUNS ?? 300);
if (!Number.isInteger(seed) || !Number.isInteger(numRuns) || numRuns < 1) {
  throw new Error('PROPERTY_SEED must be an integer and PROPERTY_RUNS must be a positive integer');
}

export const propertyConfig = {
  seed,
  numRuns,
  ...(process.env.PROPERTY_PATH ? { path: process.env.PROPERTY_PATH } : {}),
};
