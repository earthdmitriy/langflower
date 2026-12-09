/**
 * A todo list as plain data. Every function returns a new list and leaves
 * the one it was given unchanged.
 */

/** @typedef {{ readonly id: number, readonly title: string, readonly done: boolean }} Todo */

/**
 * Add a todo with the next free id. A blank title is refused.
 * @param {readonly Todo[]} todos
 * @param {string} title
 * @returns {Todo[]}
 */
export const addTodo = (todos, title) => {
	const trimmed = title.trim();
	if (trimmed.length === 0) {
		throw new Error('A todo needs a title.');
	}
	const id = todos.reduce((max, todo) => Math.max(max, todo.id), 0) + 1;
	return [...todos, { id, title: trimmed, done: false }];
};

/**
 * Mark one todo done. An unknown id changes nothing.
 * @param {readonly Todo[]} todos
 * @param {number} id
 * @returns {Todo[]}
 */
export const completeTodo = (todos, id) =>
	todos.map((todo) => (todo.id === id ? { ...todo, done: true } : todo));

/**
 * The todos that are not done yet.
 * @param {readonly Todo[]} todos
 * @returns {Todo[]}
 */
export const openTodos = (todos) => todos.filter((todo) => !todo.done);

/**
 * One line per todo: `[x] 1 Title` or `[ ] 2 Title`.
 * @param {readonly Todo[]} todos
 * @returns {string}
 */
export const formatTodos = (todos) =>
	todos
		.map((todo) => `[${todo.done ? 'x' : ' '}] ${todo.id} ${todo.title}`)
		.join('\n');
