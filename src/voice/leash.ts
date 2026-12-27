/**
 * DSH starts its speech program apart from the Host, and that program never looks whether the Host is still there: after a
 * crash it would keep its 400 MB for good. This gives it a small first module that ends it when the Host is gone.
 */
const PROGRAM = /dsh-experimental-speech-to-text-sensevoice[\\/].*worker\.[jt]s$/

interface Starts { spawn(spec: { readonly argv: readonly string[] }): unknown }

/** @returns `argv` with the check in front of the speech program; any other command as it is. */
export function onLeash(argv: readonly string[], host = process.pid): readonly string[] {
  const at = argv.findIndex(arg => PROGRAM.test(arg))
  if (at < 1) return argv
  // Signal 0 only asks whether a process is there; EPERM means that it is.
  const code = `setInterval(()=>{try{process.kill(${host},0)}catch(e){if(e.code!=='EPERM')process.exit(0)}},2000).unref()`
  return [argv[0]!, '--import', `data:text/javascript,${encodeURIComponent(code)}`, ...argv.slice(1)]
}

/** Puts the check on every start of the speech program. @returns undoes it. */
export function leashSpeech(subprocess: Starts): () => void {
  const own = Object.getOwnPropertyDescriptor(subprocess, 'spawn')
  const spawn = subprocess.spawn
  subprocess.spawn = function (this: Starts, spec) {
    const argv = onLeash(spec.argv)
    return spawn.call(this, argv === spec.argv ? spec : { ...spec, argv })
  }
  return () => {
    if (own === undefined) delete (subprocess as Partial<Starts>).spawn
    else Object.defineProperty(subprocess, 'spawn', own)
  }
}
