export function loginDestination(path: string | null) {
  return path?.startsWith("/") && !/^\/[\/\\]/.test(path) && !/[\t\r\n]/.test(path)
    ? path
    : "/dashboard";
}
