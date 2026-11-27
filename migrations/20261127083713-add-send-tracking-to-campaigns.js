'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('campaigns', 'attempts', {
      type: Sequelize.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 0,
    });
    await queryInterface.addColumn('campaigns', 'last_error', { type: Sequelize.TEXT, allowNull: true });
    await queryInterface.bulkUpdate('campaigns', { status: 'completed' }, { status: 'sent' });
  },

  async down(queryInterface) {
    await queryInterface.bulkUpdate('campaigns', { status: 'sent' }, { status: 'completed' });
    await queryInterface.removeColumn('campaigns', 'last_error');
    await queryInterface.removeColumn('campaigns', 'attempts');
  },
};
