export function onRouterTransitionStart(url: string) {
  window.dispatchEvent(new CustomEvent("app:navigating", { detail: url }));
}
