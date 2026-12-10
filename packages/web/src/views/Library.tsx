import { AppHeader } from "../parts/AppHeader.js";

export function Library() {
  return (
    <>
      <AppHeader>
        <div class="spacer" />
        <span class="meta">Sessions are saved locally</span>
      </AppHeader>
      <main class="page-message">No courses yet.</main>
    </>
  );
}
