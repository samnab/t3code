import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";

export function supportsAgentAwarenessPush() {
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}

/** The environment sends APNs itself, so this works without T3 Connect. */
export function supportsDirectPush() {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.directPush === true;
}
