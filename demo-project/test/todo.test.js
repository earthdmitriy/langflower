import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addTodo, completeTodo, formatTodos, openTodos } from '../src/todo.js';

describe('todo list', () => {
	it('adds todos with increasing ids', () => {
		const todos = addTodo(addTodo([], 'one'), ' two ');
		assert.deepEqual(todos, [
			{ id: 1, title: 'one', done: false },
			{ id: 2, title: 'two', done: false },
		]);
	});

	it('refuses a blank title', () => {
		assert.throws(() => addTodo([], '  '), /needs a title/);
	});

	it('completes one todo and leaves the list it was given unchanged', () => {
		const todos = addTodo(addTodo([], 'one'), 'two');
		const done = completeTodo(todos, 2);
		assert.equal(todos[1]?.done, false);
		assert.deepEqual(openTodos(done), [todos[0]]);
	});

	it('formats one line per todo', () => {
		const todos = completeTodo(addTodo(addTodo([], 'one'), 'two'), 1);
		assert.equal(formatTodos(todos), '[x] 1 one\n[ ] 2 two');
	});
});
