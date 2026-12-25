import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";

/** Returns true for 12-hour (AM/PM), false for 24-hour, based on the user's saved preference. */
export function useTimeFormat(): boolean {
  const { data: prefs } = useQuery({
    queryKey: ["general-preferences"],
    queryFn: async () => (await api.get("/users/preferences/general")).data,
    staleTime: Infinity,
  });
  return prefs?.timeFormat === "12";
}
