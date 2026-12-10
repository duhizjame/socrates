import "@fontsource-variable/inter";
import "@fontsource-variable/newsreader";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import "./styles/base.css";
import { h, render } from "preact";
import { App } from "./App.js";

render(h(App, {}), document.getElementById("app")!);
