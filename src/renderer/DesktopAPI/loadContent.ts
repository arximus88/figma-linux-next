import { isFigmaHost } from "Utils/Common";
import init from "./webBinding";

if (isFigmaHost(location.hostname)) {
  init(false);
}
