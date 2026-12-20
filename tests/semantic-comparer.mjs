// Run from the repo root with node tests/semantic-comparer.mjs.
import {execFileSync} from 'node:child_process'
execFileSync('dotnet',['run','--project','tests/Unit','-c','Release','--','semantic'],{stdio:'inherit'})
