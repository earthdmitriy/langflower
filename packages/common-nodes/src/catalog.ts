import type { ReactiveNodeDefinition } from '@langflower/node-sdk';
import { fakeLlmNode } from './ai/nodes/fake-llm/node.js';
import { openAiLlmNode } from './ai/nodes/openai-llm/node.js';
import { mcpHttpNode } from './mcp/mcp-http/node.js';
import { mcpStdioNode } from './mcp/mcp-stdio/node.js';
import { cliNode } from './cli/cli/node.js';
import { cliGateNode } from './cli/cli-gate/node.js';
import { chatInputNode } from './hitl/chat-input/node.js';
import { chatLoopNode } from './hitl/chat-loop/node.js';
import { reviewNode } from './ai/nodes/review/node.js';
import { critiqueNode } from './ai/nodes/critique/node.js';
import { subAgentNode } from './ai/nodes/sub-agent/node.js';
import { foremanNode } from './ai/nodes/foreman/node.js';
import { checkpointNode } from './flow/checkpoint/node.js';
import { delayNode } from './flow/delay/node.js';
import { loopHandleNode } from './flow/loop-handle/node.js';
import { workflowCallNode } from './flow/workflow-call/node.js';
import { loopNode } from './flow/loop/node.js';
import { mergeNode } from './flow/merge/node.js';
import { repeatNode } from './flow/repeat/node.js';
import { routerNode } from './flow/router/node.js';
import { hitlReviewGateNode } from './hitl/review-gate/node.js';
import { assertNode } from './logic/assert/node.js';
import { compareNode } from './logic/compare/node.js';
import { gateNode } from './logic/gate/node.js';
import { ifNode } from './logic/if/node.js';
import { switchNode } from './logic/switch/node.js';
import { finishNode } from './output/finish/node.js';
import { hintNode } from './output/hint/node.js';
import { previewNode } from './output/preview/node.js';
import { toolInspectNode } from './output/tool-inspect/node.js';
import { booleanNode } from './primitives/boolean/node.js';
import { numberNode } from './primitives/number/node.js';
import { stringNode } from './primitives/string/node.js';
import { stringMultilineNode } from './primitives/string-multiline/node.js';
import { appendFileNode } from './text/append-file/node.js';
import { concatNode } from './text/concat/node.js';
import { readFileNode } from './text/read-file/node.js';
import { splitPacedNode } from './text/split-paced/node.js';
import { writeFileNode } from './text/write-file/node.js';
import { crawlNode } from './crawl/crawl/node.js';
import { crawlToolsNode } from './crawl/crawl-tools/node.js';
import { extractLinksNode } from './crawl/extract-links/node.js';
import { fetchUrlNode } from './crawl/fetch-url/node.js';
import { savePageNode } from './crawl/save-page/node.js';
import { memoryToolsNode } from './memory/memory-tools/node.js';
import { langflowerToolsNode } from './langflower-tools/node.js';
import { toolCollectionNode } from './tools/tool-collection/node.js';
import { toolInvokeNode } from './tools/tool-invoke/node.js';
import { embedTextNode } from './embeddings/embed-text/node.js';
import { embedSimilarityNode } from './embeddings/embed-similarity/node.js';
import { embedProviderNode } from './embeddings/embed-provider/node.js';

const COMMON_REACTIVE_NODES = [
	booleanNode,
	numberNode,
	stringNode,
	stringMultilineNode,
	mergeNode,
	delayNode,
	checkpointNode,
	loopNode,
	loopHandleNode,
	workflowCallNode,
	repeatNode,
	routerNode,
	previewNode,
	hintNode,
	toolInspectNode,
	finishNode,
	concatNode,
	splitPacedNode,
	readFileNode,
	writeFileNode,
	appendFileNode,
	hitlReviewGateNode,
	chatLoopNode,
	chatInputNode,
	fakeLlmNode,
	openAiLlmNode,
	mcpStdioNode,
	mcpHttpNode,
	cliNode,
	cliGateNode,
	reviewNode,
	critiqueNode,
	subAgentNode,
	foremanNode,
	assertNode,
	ifNode,
	gateNode,
	compareNode,
	switchNode,
	memoryToolsNode,
	langflowerToolsNode,
	toolCollectionNode,
	toolInvokeNode,
	fetchUrlNode,
	extractLinksNode,
	savePageNode,
	crawlNode,
	crawlToolsNode,
	embedTextNode,
	embedSimilarityNode,
	embedProviderNode,
] as const;

export type CommonReactiveNodeCatalog = Record<string, ReactiveNodeDefinition>;

const COMMON_REACTIVE_NODE_CATALOG: CommonReactiveNodeCatalog =
	// TODO(lint): no-unnecessary-type-assertion — double cast needed for the types; lint flags only the inner part.
	Object.fromEntries(COMMON_REACTIVE_NODES.map((node) => [node.type, node]));

export function getCommonReactiveNodeCatalog(): CommonReactiveNodeCatalog {
	return COMMON_REACTIVE_NODE_CATALOG;
}

export function getCommonReactiveNode(
	type: string,
): ReactiveNodeDefinition | undefined {
	return COMMON_REACTIVE_NODE_CATALOG[type];
}

export { COMMON_ROUTER_TYPE } from './flow/router/router-constants.js';
export {
	resolveWorkflowNodeDefinition,
	type ResolveWorkflowNodeInstance,
} from './resolve-workflow-node-definition.js';
