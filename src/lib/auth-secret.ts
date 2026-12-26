export function getAuthSecret(): string | undefined {
  const configured = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (process.env.NODE_ENV === "production") return configured && configured.length >= 32 && configured !== "development-only-secret-change-before-deploy" ? configured : undefined;
  return configured || "development-only-secret-change-before-deploy";
}
