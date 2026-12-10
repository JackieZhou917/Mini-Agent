document.addEventListener('DOMContentLoaded', () => {
  const newTodoInput = document.getElementById('new-todo');
  const addBtn = document.getElementById('add-btn');
  const todoList = document.getElementById('todo-list');

  // 加载待办事项（从 localStorage）
  let todos = JSON.parse(localStorage.getItem('todos')) || [];

  // 渲染列表
  const renderTodos = () => {
    if (todos.length === 0) {
      todoList.innerHTML = '<li class="empty-state">暂无待办事项，添加一个吧！</li>';
      return;
    }
    todoList.innerHTML = '';
    todos.forEach((todo, index) => {
      const li = document.createElement('li');
      li.className = `todo-item ${todo.completed ? 'completed' : ''}`;
      li.innerHTML = `
        <input type="checkbox" class="todo-checkbox" ${todo.completed ? 'checked' : ''} data-index="${index}">
        <p class="todo-text">${escapeHtml(todo.text)}</p>
        <button class="delete-btn" data-index="${index}">✕</button>
      `;
      todoList.appendChild(li);
    });
  };

  // 转义 HTML 防 XSS
  const escapeHtml = (text) => {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  };

  // 添加新待办
  const addTodo = () => {
    const text = newTodoInput.value.trim();
    if (!text) return;
    todos.push({ text, completed: false });
    saveTodos();
    newTodoInput.value = '';
    renderTodos();
  };

  // 保存到 localStorage
  const saveTodos = () => {
    localStorage.setItem('todos', JSON.stringify(todos));
  };

  // 绑定事件
  addBtn.addEventListener('click', addTodo);
  newTodoInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') addTodo();
  });

  // 删除 & 切换完成状态（事件委托）
  todoList.addEventListener('click', (e) => {
    const index = e.target.dataset.index;
    if (index === undefined) return;

    if (e.target.classList.contains('delete-btn')) {
      todos.splice(index, 1);
      saveTodos();
      renderTodos();
    } else if (e.target.classList.contains('todo-checkbox')) {
      todos[index].completed = e.target.checked;
      saveTodos();
      renderTodos();
    }
  });

  // 首次渲染
  renderTodos();
});