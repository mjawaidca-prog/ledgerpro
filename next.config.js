/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ['@prisma/client', 'pdf-parse', '@react-pdf/renderer'],
  },
};

module.exports = nextConfig;
