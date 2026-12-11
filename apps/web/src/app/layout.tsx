import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DocuLens — Grounded Document Chat',
  description:
    'Private, versioned PDF knowledge workspace with hybrid retrieval and verbatim source citations.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
