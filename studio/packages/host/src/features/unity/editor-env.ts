// Unity resolves installed SDKs and its own licensing service. A test project never needs Studio,
// model provider or authenticated CLI environment variables from the desktop process.
const systemKeys = new Set([
  "ALLUSERSPROFILE", "APPDATA", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
  "COMPUTERNAME", "COMSPEC", "DRIVERDATA", "HOME", "HOMEDRIVE", "HOMEPATH", "LANG", "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL", "PROCESSOR_REVISION", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
  "PUBLIC", "SESSIONNAME", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "USERDOMAIN", "USERNAME",
  "USERPROFILE", "WINDIR", "PSMODULEPATH", "DOTNET_ROOT", "DOTNET_ROOT(X86)", "ANDROID_HOME", "ANDROID_SDK_ROOT",
  "ANDROID_NDK_ROOT", "JAVA_HOME", "UNITY_CACHE_DIR", "UPM_CACHE_ROOT", "UPM_NPM_CACHE_PATH", "UPM_CACHE_PATH",
]);

export function unityEditorEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => systemKeys.has(name.toUpperCase())));
}
