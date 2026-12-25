import { redirect } from "next/navigation";

// Existing bookmarks and protected routes still point to /login.
export default async function LoginRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { next, redirect: alias, error } = await searchParams;
  const target = next ?? alias;
  const query = new URLSearchParams({
    login: typeof target === "string" ? target : "/dashboard",
  });
  if (error === "auth_callback_failed") query.set("error", error);
  redirect(`/?${query}`);
}
