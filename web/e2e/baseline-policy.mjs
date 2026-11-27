import {resolve} from 'node:path';
// Prevent accidental use of the prepared observation database by the E2E suite.
// This is a test preflight, not a security boundary or proof of Docker isolation.
export function protectsObservations({baselineExists,mainDirectory,localDirectory,mainOrigin,baseURL}){
  if(!baselineExists)return false;
  if(resolve(localDirectory)===resolve(mainDirectory)||!mainOrigin)return true;
  return new URL(baseURL).origin===new URL(mainOrigin).origin;
}
