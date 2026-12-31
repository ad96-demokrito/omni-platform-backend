/**
 * The whole environment of a test run. Values are throwaway; services default to backend/docker-compose.yml and can be
 * pointed elsewhere (CI) with TEST_* variables.
 */
export const testEnv: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "error",
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://omni:omni@localhost:5435/omni_test",
  // Database 15 keeps test locks away from the development server's keys.
  REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15",
  MONGODB_URI: process.env.TEST_MONGODB_URI ?? "mongodb://localhost:27018",
  MONGODB_DB_NAME: "omni_test",
  JWT_SECRET: "test-only-jwt-secret-0123456789abcdef",
  ENCRYPTION_KEY: "test-only-encryption-key-0123456789abcdef",
  META_APP_SECRET: "test-only-meta-app-secret",
  PLAN_ENFORCEMENT: "off",
};
