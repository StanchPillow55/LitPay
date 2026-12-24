/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 14 cannot drive ESLint 9. Run `npm run lint` instead.
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
