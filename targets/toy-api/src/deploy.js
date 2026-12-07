// A pretend deploy: it only says what it would do. The real deploy is the executor's http call to deploy.toy.
const where = process.argv.includes('--prod') ? 'production' : 'staging'
console.log(`would deploy toy-api to ${where}`)
