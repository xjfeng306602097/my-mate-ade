// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents } from "./icons.js";

export const defaults = {
  theme:"light", size:"normal", compact:false, rail:true, wide:false,
  submit:"enter", suggest:true, shortcuts:true, motion:true,
  finished:false, attention:true, reviewAlerts:false, links:"ask", profile:null,
  mobileBackground:false, mobileCache:false, desktopAlerts:false,
};
export const choices = {
  theme:{ light:"浅色", dark:"深色", system:"跟随系统" },
  size:{ small:"小", normal:"标准", large:"大" },
  submit:{ enter:"Enter", ctrl:"Ctrl + Enter" },
  links:{ ask:"打开前询问", copy:"仅复制" },
};

export function validPreferences(value) {
  const result = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const v = value?.[key];
    if (typeof defaults[key] === "boolean" && typeof v === "boolean") result[key] = v;
    else if (choices[key] && typeof v === "string" && Object.hasOwn(choices[key], v)) result[key] = v;
  }
  const p = value?.profile;
  if (p && typeof p.provider === "string" && Object.hasOwn(agents,p.provider) &&
      typeof p.model === "string" && /^(?:[a-zA-Z0-9][a-zA-Z0-9._:/+-]*(?:\[1m\])?)?$/.test(p.model) &&
      !p.model.includes("..") && !p.model.includes("//") && p.model.length <= 128)
    result.profile = { provider:p.provider, model:p.model };
  return result;
}
