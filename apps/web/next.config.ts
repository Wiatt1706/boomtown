import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // 工作区包以 TS 源码提供，由 Next 一并转译
  transpilePackages: ["three", "@boomtown/shared", "@boomtown/world"],
  turbopack: {
    resolveAlias: {
      react: "./node_modules/react",
      three: "./node_modules/three",
      "@react-three/fiber": "./node_modules/@react-three/fiber",
      "@react-three/drei": "./node_modules/@react-three/drei",
    },
  },
};

export default nextConfig;
