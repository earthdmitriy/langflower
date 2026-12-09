import { addTodo, completeTodo, formatTodos, openTodos } from './todo.js';

// `npm start`: builds a sample list and prints it, then exits.
const todos = completeTodo(
	['Read the README', 'Run the tests', 'Ask an agent for a feature'].reduce(
		addTodo,
		[],
	),
	1,
);

console.log(formatTodos(todos));
console.log(`${openTodos(todos).length} of ${todos.length} open`);
