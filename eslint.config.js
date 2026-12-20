export default [{
  files:['wwwroot/*.js','desktop/ui/*.js','tests/*.mjs','frontend/*.mjs','scripts/*.mjs'],
  languageOptions:{ecmaVersion:2024,sourceType:'module'},
  rules:{
    'no-const-assign':'error',
    'no-dupe-args':'error',
    'no-dupe-keys':'error',
    'no-duplicate-case':'error',
    'no-fallthrough':'error',
    'no-func-assign':'error',
    'no-import-assign':'error',
    'no-unsafe-finally':'error',
    'no-unreachable':'error',
    'no-unexpected-multiline':'error',
    'no-async-promise-executor':'error',
    'valid-typeof':'error'
  }
}]
