// Extends the Wrangler-generated Cloudflare.Env (worker-configuration.d.ts)
// with test-only and local-dev bindings.
declare namespace Cloudflare {
  interface Env {
    ADMIN_DEV_BYPASS?: string;
    TEST_MIGRATIONS?: import("cloudflare:test").D1Migration[];
  }
}
