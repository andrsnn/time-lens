import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // To test `next dev` from a phone over another hostname (for example `tailscale serve`),
  // set DEV_ORIGIN to that hostname. Hostname only, no scheme or port.
  allowedDevOrigins: process.env.DEV_ORIGIN ? [process.env.DEV_ORIGIN] : [],
};

export default nextConfig;
