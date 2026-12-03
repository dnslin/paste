import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // SQLite, volume keys and attachments belong to the deployment volume.
  outputFileTracingExcludes: { "/*": ["./data/**/*"] },
  serverExternalPackages: ["better-sqlite3"],
};

export default nextConfig;
