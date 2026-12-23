import './globals.css';

export const metadata = {
  title: 'HCMYTB',
  description: 'HCMYTB',
};

export default function RootLayout({ children }) {
  return (
    <html lang="vi">
      <body>{children}</body>
    </html>
  );
}
