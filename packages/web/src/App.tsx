import { useRoute } from "./lib/router.js";
import { Library } from "./views/Library.js";
import { AppHeader } from "./parts/AppHeader.js";
import { SessionPage } from "./views/SessionPage.js";

export function App() {
  const route = useRoute();
  switch (route.name) {
    case "library":
      return <Library />;
    case "session":
      return <SessionPage key={route.id} id={route.id} view={route.view} />;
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
