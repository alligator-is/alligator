/**
 * Monaco with only what the app needs (PLANUNG 61, step 5.3): the editor, its usual editing
 * features and JSON with validation. Without the other languages and the TypeScript, CSS and HTML
 * workers of `monaco-editor`'s main entry (about 10 MB less).
 */
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js"
import "monaco-editor/editor/contrib/clipboard/browser/clipboard.js"
import "monaco-editor/editor/contrib/comment/browser/comment.js"
import "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js"
import "monaco-editor/editor/contrib/folding/browser/folding.js"
import "monaco-editor/editor/contrib/hover/browser/hoverContribution.js"
import "monaco-editor/editor/contrib/linesOperations/browser/linesOperations.js"
import "monaco-editor/editor/contrib/multicursor/browser/multicursor.js"
import "monaco-editor/editor/contrib/smartSelect/browser/smartSelect.js"
import "monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js"
import "monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js"
import "monaco-editor/editor/contrib/find/browser/findController.js"
import "monaco-editor/editor/contrib/suggest/browser/suggestController.js"
import "monaco-editor/features/find/register.js"
import "monaco-editor/editor/common/standaloneStrings.js"
import "monaco-editor/languages/features/json/register.js"
import "../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css"
import "../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon-modifiers.css"

export * from "monaco-editor/editor/editor.api.js"
export { jsonDefaults } from "monaco-editor/languages/features/json/register.js"
