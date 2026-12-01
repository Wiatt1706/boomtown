import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // 允许局域网设备用内网 IP 访问 dev server；否则 Next 16 会对带该 Origin
  // 的 _next/chunk 请求返回 403（表现为页面加载一半、three 等大包被拒）。
  allowedDevOrigins: ["192.168.1.4", "192.168.1.4:3001"],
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
