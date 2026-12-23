import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@sentinx/shared"],
  reactStrictMode: true,
};

export default nextConfig;
