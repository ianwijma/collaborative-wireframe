import { createRoot } from "react-dom/client";
import { App } from "./App";
import { readSession } from "./sync";
import { Viewer } from "./Viewer";
import "./styles.css";

// the public share link (`view=1`) gets its own read-only page, so no edit control can exist in it
const viewer = readSession()?.view === true;
createRoot(document.getElementById("root")!).render(viewer ? <Viewer /> : <App />);
