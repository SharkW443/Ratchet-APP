import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// base: './' keeps every asset path relative, so the build runs from any
// static host or sub-folder (the app routes on the URL hash).
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
})
