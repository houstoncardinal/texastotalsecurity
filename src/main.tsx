import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import "./i18n";
import { installClickTracking } from "./lib/analytics";

installClickTracking();

createRoot(document.getElementById("root")!).render(<App />);
