import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // 객체에서 열을 제외하기 위한 `_x` 구조 분해는 허용
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 선택 실행용 Playwright 스크립트(CommonJS)
    "scripts/**",
    // 앱(Expo)은 자체 검사(`cd mobile && npx expo lint`)를 쓴다
    "mobile/**",
  ]),
]);

export default eslintConfig;
