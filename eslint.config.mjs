import tseslint from 'typescript-eslint'

export default tseslint.config(...tseslint.configs.recommended, {
  ignores: ['**/node_modules/**', '.next/**', 'out/**', '.amplify/**', 'next-env.d.ts', 'public/diagram/mermaid.min.js'],
})
