import { useRoute } from "./lib/router.js";
import { Library } from "./views/Library.js";
import { AppHeader } from "./parts/AppHeader.js";

export function App() {
  const route = useRoute();
  switch (route.name) {
    case "library":
      return <Library />;
    case "session":
      return (
        <>
          <AppHeader />
          <p class="page-message">Session {route.id}</p>
        </>
      );
    default:
      return (
        <>
          <AppHeader />
          <p class="page-message">
            Nothing here. <a href="/">Back to the library</a>
          </p>
        </>
      );
  }
}
