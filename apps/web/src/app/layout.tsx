import "./globals.css";

export const metadata = {
  title: "怪兽小镇大作战",
  description: "9V1 非对称卡通小镇射击",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
