"use client";

import { createContext, useContext } from "react";

/** The signed-in staff member's role, for hiding UI they can't use. The server still enforces every check. */
const RoleContext = createContext<string>("viewer");
export const RoleProvider = RoleContext.Provider;
export const useStaffRole = () => useContext(RoleContext);
